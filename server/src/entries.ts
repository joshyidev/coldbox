import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { EntrySummary, Lock, RevealedEntry, Schedule } from "@coldbox/shared";
import { DecryptionError, decryptText, encryptText, type Sealed } from "./crypto.ts";
import { convertStoredScheduleLock, type ConvertedScheduleLock } from "./legacy.ts";
import {
  decide,
  evaluateLock,
  InvalidLockError,
  NO_LOCK,
  parseLock,
  parseSchedule,
  settleLock,
  type Decision,
  type EntryAction,
  type LockClock,
  type LockState,
  type PendingTurnOff,
} from "./locks.ts";
import { randomWords } from "./words.ts";

const SUMMARY_COLUMNS = "id, name, created_at, updated_at, schedule, lock, lock_on";

interface SummaryRow {
  id: string;
  name: string;
  created_at: number;
  updated_at: number;
  /** The schedule as JSON, exactly as bound into the associated data. */
  schedule: string;
  /** The lock as JSON, exactly as bound into the associated data. */
  lock: string;
  /** Whether the entry is on. */
  lock_on: number;
}

interface FullRow extends SummaryRow {
  nonce: Uint8Array;
  ciphertext: Uint8Array;
  tag: Uint8Array;
}

const NO_LOCK_JSON = JSON.stringify(NO_LOCK.lock);
const ALWAYS_JSON = JSON.stringify(NO_LOCK.schedule);

/**
 * Associated data bound to an entry's ciphertext. Binding the id means a
 * ciphertext copied onto another row fails to decrypt instead of showing up
 * under the wrong entry. Binding the schedule, the lock and the on/off state
 * means editing them in the database file leaves the entry undecryptable
 * rather than readable.
 *
 * An entry that is off with no lock keeps the associated data entries had
 * before locks existed, and one blocked at all times keeps what entries had
 * before schedules existed, so those still decrypt. Setting either on a row
 * by hand gains nothing, because it changes the associated data too.
 */
function entryAad(id: string, scheduleJson: string, lockJson: string, on: boolean): Buffer {
  let aad = `coldbox/entry/v1/${id}`;
  if (lockJson !== NO_LOCK_JSON || on) aad += `/lock/${on ? "on" : "off"}/${lockJson}`;
  if (scheduleJson !== ALWAYS_JSON) aad += `/schedule/${scheduleJson}`;
  return Buffer.from(aad, "utf8");
}

/** Thrown when the lock rules refuse an action on an entry. */
export class LockRefusalError extends Error {
  readonly statusCode: 400 | 409 | 423;
  /**
   * Epoch milliseconds at which what refused the action next changes by
   * itself (the block ends, or the entry unlocks), if it does.
   */
  readonly changesAt: number | undefined;

  constructor(decision: Extract<Decision, { allowed: false }>) {
    super(decision.reason);
    this.name = "LockRefusalError";
    this.statusCode = decision.status;
    this.changesAt = decision.changesAt;
  }
}

/** Thrown when a stored schedule or lock cannot be read, because the row was edited by hand. */
export class DamagedEntryError extends Error {
  constructor(name: string, options?: ErrorOptions) {
    super(
      `The schedule or lock of “${name}” was changed outside Coldbox and cannot be read.`,
      options,
    );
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
  /** IANA time zone that schedules and time ranges follow. Defaults to UTC. */
  timeZone?: string;
}

/**
 * Reads and writes entries, and enforces their schedules and locks. Text
 * goes into the database only as AES-256-GCM ciphertext; names, timestamps,
 * schedules and locks are stored in the clear.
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
  /** Steps toward turning an entry off, by entry id. */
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

  /**
   * Adds an entry, which is allowed at any time. It starts off, whatever its
   * lock.
   */
  create(
    name: string,
    text: string,
    lock: Lock = NO_LOCK.lock,
    schedule: Schedule = NO_LOCK.schedule,
  ): EntrySummary {
    const clock = this.#clock();
    const scheduled = allowed(decide(NO_LOCK, { type: "setSchedule", schedule }, clock));
    const state = allowed(decide(scheduled, { type: "setLock", lock }, clock));
    const id = randomUUID();
    const scheduleJson = JSON.stringify(state.schedule);
    const lockJson = JSON.stringify(state.lock);
    const sealed = encryptText(this.#key, text, entryAad(id, scheduleJson, lockJson, state.on));
    const row = this.#db
      .prepare(
        `INSERT INTO entries
           (id, name, nonce, ciphertext, tag, created_at, updated_at, schedule, lock, lock_on)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        scheduleJson,
        lockJson,
        state.on ? 1 : 0,
      ) as unknown as SummaryRow;
    return toSummary(row, state, clock);
  }

  /**
   * The entry with its decrypted text, or undefined if there is no such
   * entry. Throws LockRefusalError while the entry is blocked.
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
   * any time; a new text only while the entry is not blocked, and it is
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
      const sealed = encryptText(this.#key, changes.text, aadOf(row));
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
   * Deletes the entry, which is allowed at any time: its text is not shown,
   * so neither a block nor a lock stands in the way. Returns false if there
   * was no such entry.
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
   * Sets a new lock or changes the current one's settings, leaving the entry
   * on or off as it was. While the entry is locked, only a tighter lock of
   * the same type is accepted, and an entry with no lock gets another lock
   * type only while it is off.
   */
  setLock(id: string, lock: Lock): EntrySummary | undefined {
    return this.#changeLock(id, { type: "setLock", lock });
  }

  /**
   * Sets when the entry is blocked, leaving it on or off as it was. While
   * the entry is locked, blocked time can only be added.
   */
  setSchedule(id: string, schedule: Schedule): EntrySummary | undefined {
    return this.#changeLock(id, { type: "setSchedule", schedule });
  }

  /**
   * Turns the entry off when its lock's condition is met. A delay lock
   * starts its wait instead, and the entry turns off when the wait ends. A
   * random text lock needs `answer`, the words of its current challenge;
   * right or wrong, the attempt uses up the challenge.
   */
  turnOff(id: string, answer?: string): EntrySummary | undefined {
    const row = this.#get(id);
    if (!row) return undefined;
    const clock = this.#clock();
    const state = this.#stateOf(row);
    if (state.pending?.type === "challenge") this.#pending.delete(id);
    return this.#apply(row, allowed(decide(state, { type: "turnOff", answer }, clock)), clock);
  }

  /**
   * Turns the entry on, which is allowed at any time. For an entry that is
   * already on, this cancels a running wait.
   */
  turnOn(id: string): EntrySummary | undefined {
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
   * Saves every entry whose delay lock's wait has ended as off, so that a
   * restart after the wait does not lose it. Until then the lock engine
   * already treats the entry as off; the server calls this every second.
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

  /**
   * Converts every entry that still has a schedule lock, from before
   * schedules and locks were split, and returns how many it converted. The
   * schedule and lock are bound to the ciphertext, so each entry's text is
   * decrypted under the old lock and sealed again under the new settings;
   * that is why this runs at startup, once the key is loaded, and not as a
   * database migration.
   *
   * An entry whose text does not decrypt is left exactly as it was, to be
   * tried again at the next start: with the wrong key file in place, changing
   * its settings would leave it unreadable under the right one too. Until
   * then it reads as what it would become (`stateOf`), and stays unreadable.
   */
  convertScheduleLocks(): number {
    const rows = this.#db
      .prepare(`SELECT ${SUMMARY_COLUMNS}, nonce, ciphertext, tag FROM entries`)
      .all() as unknown as FullRow[];
    const update = this.#db.prepare(
      "UPDATE entries SET schedule = ?, lock = ?, nonce = ?, ciphertext = ?, tag = ? WHERE id = ?",
    );
    let converted = 0;
    for (const row of rows) {
      let next: ConvertedScheduleLock | undefined;
      let text: string;
      try {
        next = convertStoredScheduleLock(JSON.parse(row.lock));
        if (!next) continue;
        text = this.#decrypt(row);
      } catch (err) {
        // A lock too damaged to read is reported when the entry is next read.
        if (
          err instanceof SyntaxError ||
          err instanceof InvalidLockError ||
          err instanceof DecryptionError
        ) {
          continue;
        }
        throw err;
      }
      const scheduleJson = JSON.stringify(next.schedule);
      const lockJson = JSON.stringify(next.lock);
      const aad = entryAad(row.id, scheduleJson, lockJson, row.lock_on === 1);
      const sealed = encryptText(this.#key, text, aad);
      update.run(scheduleJson, lockJson, sealed.nonce, sealed.ciphertext, sealed.tag, row.id);
      converted++;
    }
    return converted;
  }

  #changeLock(id: string, action: EntryAction): EntrySummary | undefined {
    const row = this.#get(id);
    if (!row) return undefined;
    const clock = this.#clock();
    return this.#apply(row, allowed(decide(this.#stateOf(row), action, clock)), clock);
  }

  /**
   * Saves `next` as the entry's state. The schedule, the lock and the on/off
   * state are part of the associated data, so a change to any of them
   * decrypts the text under the old ones and seals it again under the new.
   * An entry whose schedule or lock was edited in the database file
   * therefore fails here instead of taking the change. The pending step is
   * kept only once the row is saved.
   */
  #apply(row: FullRow, next: LockState, clock: LockClock): EntrySummary {
    const scheduleJson = JSON.stringify(next.schedule);
    const lockJson = JSON.stringify(next.lock);
    let saved: SummaryRow = row;
    if (
      scheduleJson !== row.schedule ||
      lockJson !== row.lock ||
      next.on !== (row.lock_on === 1)
    ) {
      const sealed = encryptText(
        this.#key,
        this.#decrypt(row),
        entryAad(row.id, scheduleJson, lockJson, next.on),
      );
      saved = this.#db
        .prepare(
          `UPDATE entries SET schedule = ?, lock = ?, lock_on = ?, nonce = ?, ciphertext = ?, tag = ?
           WHERE id = ? RETURNING ${SUMMARY_COLUMNS}`,
        )
        .get(
          scheduleJson,
          lockJson,
          next.on ? 1 : 0,
          sealed.nonce,
          sealed.ciphertext,
          sealed.tag,
          row.id,
        ) as unknown as SummaryRow;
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
    return decryptText(this.#key, sealed, aadOf(row));
  }

  /** The row's stored state, with any pending step kept in memory. */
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

/** The associated data the row's text is sealed under. */
function aadOf(row: SummaryRow): Buffer {
  return entryAad(row.id, row.schedule, row.lock, row.lock_on === 1);
}

function stateOf(row: SummaryRow): LockState {
  try {
    const lock: unknown = JSON.parse(row.lock);
    // A schedule lock that startup could not convert, because the text does
    // not decrypt under it, reads as what it would become.
    const converted = convertStoredScheduleLock(lock);
    return {
      schedule: converted?.schedule ?? parseSchedule(JSON.parse(row.schedule)),
      lock: converted?.lock ?? parseLock(lock),
      on: row.lock_on === 1,
    };
  } catch (err) {
    throw new DamagedEntryError(row.name, { cause: err });
  }
}

function toSummary(row: SummaryRow, state: LockState, clock: LockClock): EntrySummary {
  const { blockChangesAt, lockChangesAt, ...status } = evaluateLock(state, clock);
  // An until-date lock whose date has passed reads as no lock from that
  // moment, though the row keeps it until the entry is next changed.
  const { schedule, lock } = settleLock(state, clock);
  const iso = (t: number) => new Date(t).toISOString();
  return {
    id: row.id,
    name: row.name,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    schedule,
    lock,
    status: {
      ...status,
      ...(blockChangesAt !== undefined && { blockChangesAt: iso(blockChangesAt) }),
      ...(lockChangesAt !== undefined && { lockChangesAt: iso(lockChangesAt) }),
    },
  };
}
