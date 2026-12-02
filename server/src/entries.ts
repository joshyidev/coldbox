import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { EntrySummary, Lock, RevealedEntry } from "@coldbox/shared";
import { decryptText, encryptText, type Sealed } from "./crypto.ts";
import {
  decide,
  evaluateLock,
  NO_LOCK,
  parseLock,
  settleLock,
  type Decision,
  type EntryAction,
  type LockClock,
  type LockState,
  type PendingTurnOff,
} from "./locks.ts";
import { randomWords } from "./words.ts";

const SUMMARY_COLUMNS = "id, name, created_at, updated_at, lock, lock_on";

interface SummaryRow {
  id: string;
  name: string;
  created_at: number;
  updated_at: number;
  /** The lock as JSON, exactly as bound into the associated data. */
  lock: string;
  lock_on: number;
}

interface FullRow extends SummaryRow {
  nonce: Uint8Array;
  ciphertext: Uint8Array;
  tag: Uint8Array;
}

const NO_LOCK_JSON = JSON.stringify(NO_LOCK.lock);

/**
 * Associated data bound to an entry's ciphertext. Binding the id means a
 * ciphertext copied onto another row fails to decrypt instead of showing up
 * under the wrong entry. Binding the lock and its on/off state means editing
 * them in the database file leaves the entry undecryptable rather than
 * unlocked.
 *
 * An entry with no lock keeps the associated data entries had before locks
 * existed, so those still decrypt. Setting a lock on a locked entry's row by
 * hand gains nothing, because it changes the associated data too.
 */
function entryAad(id: string, lockJson: string, on: boolean): Buffer {
  const base = `coldbox/entry/v1/${id}`;
  if (lockJson === NO_LOCK_JSON && !on) return Buffer.from(base, "utf8");
  return Buffer.from(`${base}/lock/${on ? "on" : "off"}/${lockJson}`, "utf8");
}

/** Thrown when the lock rules refuse an action on an entry. */
export class LockRefusalError extends Error {
  readonly statusCode: 400 | 409 | 423;
  /** Epoch milliseconds at which the entry next unlocks by itself, if known. */
  readonly unlocksAt: number | undefined;

  constructor(decision: Extract<Decision, { allowed: false }>) {
    super(decision.reason);
    this.name = "LockRefusalError";
    this.statusCode = decision.status;
    this.unlocksAt = decision.unlocksAt;
  }
}

/** Thrown when a stored lock cannot be read, because the row was edited by hand. */
export class DamagedEntryError extends Error {
  constructor(name: string, options?: ErrorOptions) {
    super(`The lock of “${name}” was changed outside Coldbox and cannot be read.`, options);
    this.name = "DamagedEntryError";
  }
}

export interface EntryStoreOptions {
  /** The wall clock, in epoch milliseconds. Defaults to `Date.now`. */
  now?: () => number;
  /**
   * A monotonic clock in milliseconds, which changing the system clock does
   * not move. Delay waits run on it. Defaults to `performance.now`.
   */
  monotonic?: () => number;
  /** IANA time zone that schedule windows follow. Defaults to UTC. */
  timeZone?: string;
}

/**
 * Reads and writes entries, and enforces their locks. Text goes into the
 * database only as AES-256-GCM ciphertext; names, timestamps and locks are
 * stored in the clear.
 *
 * Every method that touches an entry asks the lock engine first, and changes
 * nothing if it refuses. Each method runs synchronously from read to write,
 * so no other request can change the entry in between.
 *
 * A random text lock's challenge and a delay lock's running wait are kept in
 * memory only, so a restart drops them.
 */
export class EntryStore {
  readonly #db: DatabaseSync;
  readonly #key: Uint8Array;
  readonly #now: () => number;
  readonly #monotonic: () => number;
  readonly timeZone: string;
  /** Steps toward turning a lock off, by entry id. */
  readonly #pending = new Map<string, PendingTurnOff>();

  constructor(
    db: DatabaseSync,
    key: Uint8Array,
    { now = Date.now, monotonic = () => performance.now(), timeZone = "UTC" }: EntryStoreOptions = {},
  ) {
    this.#db = db;
    this.#key = key;
    this.#now = now;
    this.#monotonic = monotonic;
    this.timeZone = timeZone;
  }

  count(): number {
    return countEntries(this.#db);
  }

  /** Every entry without its text, sorted by name. */
  list(): EntrySummary[] {
    const clock = this.#clock();
    const rows = this.#db
      .prepare(`SELECT ${SUMMARY_COLUMNS} FROM entries ORDER BY name COLLATE NOCASE, created_at`)
      .all() as unknown as SummaryRow[];
    return rows.map((row) => toSummary(row, this.#stateOf(row), clock));
  }

  /** Adds an entry, which is allowed at any time. Its lock, if given, starts on. */
  create(name: string, text: string, lock: Lock = NO_LOCK.lock): EntrySummary {
    const clock = this.#clock();
    const state = allowed(decide(NO_LOCK, { type: "setLock", lock }, clock));
    const id = randomUUID();
    const lockJson = JSON.stringify(state.lock);
    const sealed = encryptText(this.#key, text, entryAad(id, lockJson, state.on));
    const row = this.#db
      .prepare(
        `INSERT INTO entries (id, name, nonce, ciphertext, tag, created_at, updated_at, lock, lock_on)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING ${SUMMARY_COLUMNS}`,
      )
      .get(
        id,
        name.trim(),
        sealed.nonce,
        sealed.ciphertext,
        sealed.tag,
        clock.now,
        clock.now,
        lockJson,
        state.on ? 1 : 0,
      ) as unknown as SummaryRow;
    return toSummary(row, state, clock);
  }

  /**
   * The entry with its decrypted text, or undefined if there is no such
   * entry. Throws LockRefusalError while the entry is locked.
   */
  reveal(id: string): RevealedEntry | undefined {
    const row = this.#get(id);
    if (!row) return undefined;
    const clock = this.#clock();
    const state = this.#stateOf(row);
    allowed(decide(state, { type: "reveal" }, clock));
    return { ...toSummary(row, state, clock), text: this.#decrypt(row) };
  }

  /**
   * Renames the entry, replaces its text, or both. Renaming is allowed at
   * any time; a new text only while the entry is unlocked, and it is
   * encrypted under a fresh nonce. Returns undefined if there is no such
   * entry.
   */
  update(id: string, changes: { name?: string; text?: string }): EntrySummary | undefined {
    const row = this.#get(id);
    if (!row) return undefined;
    const clock = this.#clock();
    const state = this.#stateOf(row);
    allowed(decide(state, { type: "rename" }, clock));
    if (changes.text !== undefined) allowed(decide(state, { type: "editText" }, clock));

    const assignments = ["updated_at = ?"];
    const values: (string | number | Uint8Array)[] = [clock.now];
    if (changes.name !== undefined) {
      assignments.push("name = ?");
      values.push(changes.name.trim());
    }
    if (changes.text !== undefined) {
      const sealed = encryptText(this.#key, changes.text, entryAad(id, row.lock, row.lock_on === 1));
      assignments.push("nonce = ?", "ciphertext = ?", "tag = ?");
      values.push(sealed.nonce, sealed.ciphertext, sealed.tag);
    }
    const updated = this.#db
      .prepare(
        `UPDATE entries SET ${assignments.join(", ")} WHERE id = ?
         RETURNING ${SUMMARY_COLUMNS}`,
      )
      .get(...values, id) as SummaryRow | undefined;
    return updated && toSummary(updated, state, clock);
  }

  /**
   * Deletes the entry, only while it is unlocked. Returns false if there was
   * no such entry.
   */
  delete(id: string): boolean {
    const row = this.#get(id);
    if (!row) return false;
    allowed(decide(this.#stateOf(row), { type: "delete" }, this.#clock()));
    const result = this.#db.prepare("DELETE FROM entries WHERE id = ?").run(id);
    this.#pending.delete(id);
    return result.changes > 0;
  }

  /**
   * Sets a new lock or changes the current one's settings, and turns it on.
   * While the entry is locked, only a tighter lock of the same type is
   * accepted.
   */
  setLock(id: string, lock: Lock): EntrySummary | undefined {
    return this.#changeLock(id, { type: "setLock", lock });
  }

  /**
   * Turns the lock off when its condition is met. A delay lock starts its
   * wait instead, and turns off when the wait ends. A random text lock needs
   * `answer`, the words of its current challenge; right or wrong, the
   * attempt uses up the challenge.
   */
  turnLockOff(id: string, answer?: string): EntrySummary | undefined {
    const row = this.#get(id);
    if (!row) return undefined;
    const clock = this.#clock();
    const state = this.#stateOf(row);
    if (state.pending?.type === "challenge") this.#pending.delete(id);
    return this.#apply(row, allowed(decide(state, { type: "turnOff", answer }, clock)), clock);
  }

  /**
   * Turns the lock back on, which is allowed at any time. For a lock that is
   * already on, this cancels a running wait.
   */
  turnLockOn(id: string): EntrySummary | undefined {
    return this.#changeLock(id, { type: "turnOn" });
  }

  /**
   * New words for a random text lock's owner to type, replacing any shown
   * before. Returns undefined if there is no such entry.
   */
  startChallenge(id: string): string[] | undefined {
    const row = this.#get(id);
    if (!row) return undefined;
    const clock = this.#clock();
    const state = this.#stateOf(row);
    const words = state.lock.type === "randomText" ? randomWords(state.lock.words) : [];
    this.#apply(row, allowed(decide(state, { type: "startChallenge", words }, clock)), clock);
    return words;
  }

  /**
   * Saves every delay lock whose wait has ended as off, so that a restart
   * after the wait does not lose it. Until then the lock engine already
   * treats the lock as off; the server calls this every second.
   */
  settleWaits(): void {
    const clock = this.#clock();
    for (const [id, pending] of this.#pending) {
      if (pending.type !== "wait" || clock.monotonic < pending.endsAt) continue;
      const row = this.#get(id);
      const state = row && this.#stateOf(row);
      // Settled once: if the entry cannot be saved, the error goes to the
      // caller and the wait is dropped rather than retried every second.
      this.#pending.delete(id);
      if (row && state) this.#apply(row, settleLock(state, clock), clock);
    }
  }

  #changeLock(id: string, action: EntryAction): EntrySummary | undefined {
    const row = this.#get(id);
    if (!row) return undefined;
    const clock = this.#clock();
    return this.#apply(row, allowed(decide(this.#stateOf(row), action, clock)), clock);
  }

  /**
   * Saves `next` as the entry's lock state. The lock is part of the
   * associated data, so a change to it or to its on/off state decrypts the
   * text under the old lock and seals it again under the new one. An entry
   * whose lock was edited in the database file therefore fails here instead
   * of taking the change. The pending step is kept only once the row is
   * saved.
   */
  #apply(row: FullRow, next: LockState, clock: LockClock): EntrySummary {
    const lockJson = JSON.stringify(next.lock);
    let saved: SummaryRow = row;
    if (lockJson !== row.lock || next.on !== (row.lock_on === 1)) {
      const sealed = encryptText(this.#key, this.#decrypt(row), entryAad(row.id, lockJson, next.on));
      saved = this.#db
        .prepare(
          `UPDATE entries SET lock = ?, lock_on = ?, nonce = ?, ciphertext = ?, tag = ?
           WHERE id = ? RETURNING ${SUMMARY_COLUMNS}`,
        )
        .get(lockJson, next.on ? 1 : 0, sealed.nonce, sealed.ciphertext, sealed.tag, row.id) as
        unknown as SummaryRow;
    }
    if (next.pending) this.#pending.set(row.id, next.pending);
    else this.#pending.delete(row.id);
    return toSummary(saved, next, clock);
  }

  #get(id: string): FullRow | undefined {
    return this.#db
      .prepare(`SELECT ${SUMMARY_COLUMNS}, nonce, ciphertext, tag FROM entries WHERE id = ?`)
      .get(id) as FullRow | undefined;
  }

  #decrypt(row: FullRow): string {
    const sealed: Sealed = { nonce: row.nonce, ciphertext: row.ciphertext, tag: row.tag };
    return decryptText(this.#key, sealed, entryAad(row.id, row.lock, row.lock_on === 1));
  }

  /** The row's stored lock state, with any pending step kept in memory. */
  #stateOf(row: SummaryRow): LockState {
    const state = stateOf(row);
    const pending = this.#pending.get(row.id);
    return pending ? { ...state, pending } : state;
  }

  #clock(): LockClock {
    return { now: this.#now(), monotonic: this.#monotonic(), timeZone: this.timeZone };
  }
}

export function countEntries(db: DatabaseSync): number {
  const row = db.prepare("SELECT count(*) AS n FROM entries").get() as { n: number };
  return row.n;
}

function allowed(decision: Decision): LockState {
  if (!decision.allowed) throw new LockRefusalError(decision);
  return decision.state;
}

function stateOf(row: SummaryRow): LockState {
  try {
    return { lock: parseLock(JSON.parse(row.lock)), on: row.lock_on === 1 };
  } catch (err) {
    throw new DamagedEntryError(row.name, { cause: err });
  }
}

function toSummary(row: SummaryRow, state: LockState, clock: LockClock): EntrySummary {
  const { changesAt, ...status } = evaluateLock(state, clock);
  return {
    id: row.id,
    name: row.name,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    lock: state.lock,
    status: {
      ...status,
      ...(changesAt !== undefined && { changesAt: new Date(changesAt).toISOString() }),
    },
  };
}
