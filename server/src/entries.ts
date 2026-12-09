import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  ActivityEvent,
  EntrySummary,
  Lock,
  RestoreCheckResponse,
  RestoreResponse,
  RevealedEntry,
  Schedule,
} from "@coldbox/shared";
import { ActivityLog, changesBetween, refusalOf } from "./activity.ts";
import { backupFileName, readBackup, writeBackup, type Backup } from "./backup.ts";
import { DecryptionError, decryptText, encryptText, type Sealed } from "./crypto.ts";
import {
  decide,
  evaluateLock,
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
const STORED_COLUMNS = `${SUMMARY_COLUMNS}, nonce, ciphertext, tag`;
/** How every stored until-date lock begins: `parseLock` writes the type first. */
const UNTIL_LOCK_PREFIX = '{"type":"until"';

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

/** An entry as its row holds it, which is also how a backup file keeps it (backup.ts). */
export interface StoredEntry extends SummaryRow {
  nonce: Uint8Array;
  ciphertext: Uint8Array;
  tag: Uint8Array;
}

/** An entry about to be added: by its owner, or by a restore from a backup file. */
interface NewEntry {
  name: string;
  text: string;
  /** Epoch milliseconds. A restored entry keeps the dates it had. */
  createdAt: number;
  updatedAt: number;
  /**
   * Its schedule and lock, and whether it is on. An entry its owner adds is
   * off; a restored one is on if it was when the backup was made.
   */
  state: LockState;
}

/**
 * Associated data bound to an entry's ciphertext. Binding the id means a
 * ciphertext copied onto another row fails to decrypt instead of showing up
 * under the wrong entry. Binding the schedule, the lock and the on/off state
 * means editing them in the database file leaves the entry undecryptable
 * rather than readable.
 */
function entryAad(id: string, scheduleJson: string, lockJson: string, on: boolean): Buffer {
  return Buffer.from(
    `coldbox/entry/v1/${id}/lock/${on ? "on" : "off"}/${lockJson}/schedule/${scheduleJson}`,
    "utf8",
  );
}

/** Thrown when the lock rules refuse an action on an entry. */
export class LockRefusalError extends Error {
  readonly statusCode: 400 | 409 | 423;
  /**
   * Epoch milliseconds at which what refused the action next changes by
   * itself (the block ends, or the entry unlocks), if it does.
   */
  readonly changesAt: number | undefined;
  /** The message with its times on the 12-hour clock. */
  readonly message12: string;

  constructor(decision: Extract<Decision, { allowed: false }>) {
    super(decision.reason);
    this.name = "LockRefusalError";
    this.message12 = decision.reason12;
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
  /** The log that records what happens to the entries. Defaults to one on the same database. */
  activity?: ActivityLog;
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
 * What happens goes into the activity log: each change in the same
 * transaction as its line, so that neither is saved without the other, and
 * each request refused because the entry is blocked or locked.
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
  readonly #activity: ActivityLog;
  /** Steps toward turning an entry off, by entry id. */
  readonly #pending = new Map<string, PendingTurnOff>();
  /** Entries that `settle` could not save. It leaves each alone until the entry is next saved. */
  readonly #unsettled = new Set<string>();

  constructor(
    db: DatabaseSync,
    key: Uint8Array,
    {
      now = Date.now,
      monotonic = () => performance.now(),
      timeZone = "UTC",
      activity = new ActivityLog(db),
    }: EntryStoreOptions = {},
  ) {
    this.#db = db;
    this.#key = key;
    this.#now = now;
    this.#monotonic = monotonic;
    this.timeZone = timeZone;
    this.#activity = activity;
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
    const state = newEntryState(schedule, lock, clock);
    return this.#transaction(() => {
      const row = this.#insert({ name, text, createdAt: clock.now, updatedAt: clock.now, state });
      // A schedule or a lock it was added with reads as a change from a new
      // entry's own.
      this.#record(row, clock, [{ type: "added" }, ...changesBetween(NO_LOCK, state)]);
      return toSummary(row, state, clock);
    });
  }

  /**
   * The entry with its decrypted text, or undefined if there is no such
   * entry. Throws LockRefusalError while the entry is blocked.
   */
  reveal(id: string): RevealedEntry | undefined {
    const clock = this.#clock();
    const found = this.#load(id, clock);
    if (!found) return undefined;
    const { row, state } = found;
    this.#decide(row, state, { type: "reveal" }, clock);
    const text = this.#decrypt(row);
    // Logged before the text leaves, so a reveal that cannot be logged fails.
    this.#record(row, clock, [{ type: "revealed" }]);
    return { ...toSummary(row, state, clock), text };
  }

  /**
   * Renames the entry, replaces its text, or both. Renaming is allowed at
   * any time; a new text only while the entry is not blocked, and it is
   * encrypted under a fresh nonce. Returns undefined if there is no such
   * entry.
   */
  update(id: string, changes: { name?: string; text?: string }): EntrySummary | undefined {
    const clock = this.#clock();
    const found = this.#load(id, clock);
    if (!found) return undefined;
    const { row, state } = found;
    this.#decide(row, state, { type: "rename" }, clock);
    if (changes.text !== undefined) this.#decide(row, state, { type: "editText" }, clock);

    const assignments = ["updated_at = ?"];
    const values: (string | number | Uint8Array)[] = [clock.now];
    const events: ActivityEvent[] = [];
    if (changes.name !== undefined) {
      const name = changes.name.trim();
      assignments.push("name = ?");
      values.push(name);
      if (name !== row.name) events.push({ type: "renamed", from: row.name });
    }
    if (changes.text !== undefined) {
      const sealed = encryptText(this.#key, changes.text, aadOf(row));
      assignments.push("nonce = ?", "ciphertext = ?", "tag = ?");
      values.push(sealed.nonce, sealed.ciphertext, sealed.tag);
      events.push({ type: "textEdited" });
    }
    return this.#transaction(() => {
      const updated = this.#db
        .prepare(
          `UPDATE entries SET ${assignments.join(", ")} WHERE id = ?
           RETURNING ${SUMMARY_COLUMNS}`,
        )
        .get(...values, id) as SummaryRow | undefined;
      if (!updated) return undefined;
      // Under the new name, for a rename.
      this.#record(updated, clock, events);
      return toSummary(updated, state, clock);
    });
  }

  /**
   * Deletes the entry, which is allowed at any time: its text is not shown,
   * so neither a block nor a lock stands in the way. Returns false if there
   * was no such entry.
   */
  delete(id: string): boolean {
    const row = this.#get(id);
    if (!row) return false;
    const clock = this.#clock();
    allowed(decide(this.#stateOf(row), { type: "delete" }, clock));
    this.#transaction(() => {
      this.#db.prepare("DELETE FROM entries WHERE id = ?").run(id);
      this.#record(row, clock, [{ type: "deleted" }]);
    });
    this.#pending.delete(id);
    this.#unsettled.delete(id);
    return true;
  }

  /**
   * Sets a new lock or changes the current one's settings, leaving the entry
   * on or off as it was. While the entry is locked, only a tighter lock of
   * the same type is accepted, and an entry with no lock gets another lock
   * type only while it is off.
   */
  setLock(id: string, lock: Lock): EntrySummary | undefined {
    return this.#change(id, { type: "setLock", lock });
  }

  /**
   * Sets when the entry is blocked, leaving it on or off as it was. While
   * the entry is locked, blocked time can only be added.
   */
  setSchedule(id: string, schedule: Schedule): EntrySummary | undefined {
    return this.#change(id, { type: "setSchedule", schedule });
  }

  /**
   * Turns the entry off when its lock's condition is met. A delay lock
   * starts its wait instead, and the entry turns off when the wait ends. A
   * random text lock needs `answer`, the words of its current challenge;
   * right or wrong, the attempt uses up the challenge.
   */
  turnOff(id: string, answer?: string): EntrySummary | undefined {
    const clock = this.#clock();
    const found = this.#load(id, clock);
    if (!found) return undefined;
    const { row, state } = found;
    if (state.pending?.type === "challenge") this.#pending.delete(id);
    const next = this.#decide(row, state, { type: "turnOff", answer }, clock);
    return this.#apply(row, state, next, clock);
  }

  /**
   * Turns the entry on, which is allowed at any time. For an entry that is
   * already on, this cancels a running wait.
   */
  turnOn(id: string): EntrySummary | undefined {
    return this.#change(id, { type: "turnOn" });
  }

  /**
   * New words for a random text lock's owner to type, replacing any shown
   * before. Returns undefined if there is no such entry.
   */
  startChallenge(id: string): string[] | undefined {
    const clock = this.#clock();
    const found = this.#load(id, clock);
    if (!found) return undefined;
    const { row, state } = found;
    const words = state.lock.type === "randomText" ? randomWords(state.lock.words) : [];
    const next = this.#decide(row, state, { type: "startChallenge", words }, clock);
    this.#apply(row, state, next, clock);
    return words;
  }

  /**
   * Saves what time has done to the entries by itself, and logs it. An entry
   * whose delay lock's wait has ended is off. So is one whose until-date
   * lock's date has passed, and it has no lock from then on. The lock engine
   * treats both that way already; the server calls this every second, so
   * that the log gets its line when it happens and a restart after a wait
   * does not lose it.
   */
  settle(): void {
    const clock = this.#clock();
    const due: string[] = [];
    for (const [id, pending] of this.#pending) {
      if (pending.type === "wait" && clock.monotonic >= pending.endsAt) due.push(id);
    }
    const dated = this.#db
      .prepare(`SELECT ${SUMMARY_COLUMNS} FROM entries WHERE lock LIKE ?`)
      .all(`${UNTIL_LOCK_PREFIX}%`) as unknown as SummaryRow[];
    for (const row of dated) {
      if (this.#unsettled.has(row.id)) continue;
      let state: LockState;
      try {
        state = stateOf(row);
      } catch {
        // A damaged row is reported when the entry is next used.
        continue;
      }
      if (settleLock(state, clock) !== state) due.push(row.id);
    }

    let failure: unknown;
    for (const id of due) {
      try {
        this.#load(id, clock);
      } catch (err) {
        // Tried once: an entry that cannot be saved loses its wait and is
        // left as it is, rather than tried again every second. The first
        // error goes to the caller.
        this.#pending.delete(id);
        this.#unsettled.add(id);
        failure ??= err;
      }
    }
    if (failure !== undefined) throw failure;
  }

  /**
   * A backup file of every entry and the key (backup.ts), with the name to
   * save it under. Allowed at any time: nothing in it is plaintext.
   */
  backup(): { name: string; contents: string } {
    const clock = this.#clock();
    const entries = this.#db
      .prepare(`SELECT ${STORED_COLUMNS} FROM entries ORDER BY name COLLATE NOCASE, created_at`)
      .all() as unknown as StoredEntry[];
    const contents = writeBackup({ madeAt: clock.now, key: this.#key, entries });
    // Logged before the file leaves, so a backup that cannot be logged fails.
    this.#activity.record(clock.now, { type: "backedUp", entries: entries.length });
    return { name: backupFileName(clock.now, this.timeZone), contents };
  }

  /** What restoring `file`, the text of a backup file, would do. Changes nothing. */
  checkRestore(file: string): RestoreCheckResponse {
    const backup = readBackup(file);
    const incoming = this.#incoming(backup, this.#clock());
    return {
      madeAt: new Date(backup.madeAt).toISOString(),
      incoming: incoming.length,
      on: countOn(incoming),
      unreadable: backup.entries.length - incoming.length,
      timeZone: this.timeZone,
    };
  }

  /**
   * Adds the entries of `file`, the text of a backup file, as new entries.
   * The entries already here stay as they are, and so does the key: each
   * text is decrypted with the backup's key and sealed again under this one.
   *
   * A restore is allowed at any time, and no lock is asked for it. Each
   * entry it adds keeps its schedule and lock, and arrives on or off as it
   * was when the backup was made. So an entry that was on in the backup is
   * as blocked and as locked here as any other entry that is on, and a
   * restore is no way past its schedule or lock. A backup made while an
   * entry was off does bring in a readable copy of it, so each restore is
   * logged. Either every entry that can be read comes in, or none does.
   */
  restore(file: string): RestoreResponse {
    const clock = this.#clock();
    const backup = readBackup(file);
    const incoming = this.#incoming(backup, clock);
    const result: RestoreResponse = {
      added: incoming.length,
      on: countOn(incoming),
      unreadable: backup.entries.length - incoming.length,
    };
    return this.#transaction(() => {
      this.#activity.record(clock.now, {
        type: "restored",
        added: result.added,
        unreadable: result.unreadable,
      });
      for (const entry of incoming) {
        this.#record(this.#insert(entry), clock, [
          { type: "added", restored: true },
          // An entry that arrives on gets the line that turning it on
          // leaves, so the log shows it on from here.
          ...(entry.state.on ? [{ type: "turnedOn" } as const] : []),
        ]);
      }
      return result;
    });
  }

  /**
   * The entries of `backup` that can be read, each as a restore brings it
   * in: its text, decrypted with the backup's key, its schedule and lock,
   * and on or off as the backup has it. What time has done since the backup
   * was made counts, as it does for an entry that was here all along
   * (`settleLock`): an until-date lock whose date has passed is no lock, and
   * its entry is off. A delay lock's wait that was running is not in a
   * backup, so its entry arrives on with no wait.
   *
   * An entry cannot be read when its text does not decrypt, or when its
   * schedule or lock is not one an entry could be given. Changing an entry's
   * schedule, lock or on/off state in the file leaves it unreadable too: the
   * text is bound to them, as it is in the database. So an entry that was on
   * cannot be brought in off by editing the file.
   */
  #incoming(backup: Backup, clock: LockClock): NewEntry[] {
    const incoming: NewEntry[] = [];
    for (const row of backup.entries) {
      try {
        const text = decryptText(backup.key, sealedOf(row), aadOf(row));
        const { schedule, lock, on } = settleLock(stateOf(row), clock);
        incoming.push({
          name: row.name,
          text,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          state: newEntryState(schedule, lock, clock, on),
        });
      } catch (err) {
        const unreadable =
          err instanceof DecryptionError ||
          err instanceof DamagedEntryError ||
          err instanceof LockRefusalError;
        if (!unreadable) throw err;
      }
    }
    return incoming;
  }

  /**
   * Writes the row of a new entry, which gets an id of its own and has its
   * text sealed under this store's key. The caller logs it, in the same
   * transaction.
   */
  #insert({ name, text, createdAt, updatedAt, state }: NewEntry): SummaryRow {
    const id = randomUUID();
    const scheduleJson = JSON.stringify(state.schedule);
    const lockJson = JSON.stringify(state.lock);
    const sealed = encryptText(this.#key, text, entryAad(id, scheduleJson, lockJson, state.on));
    return this.#db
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
        createdAt,
        updatedAt,
        scheduleJson,
        lockJson,
        state.on ? 1 : 0,
      ) as unknown as SummaryRow;
  }

  #change(id: string, action: EntryAction): EntrySummary | undefined {
    const clock = this.#clock();
    const found = this.#load(id, clock);
    if (!found) return undefined;
    const { row, state } = found;
    return this.#apply(row, state, this.#decide(row, state, action, clock), clock);
  }

  /**
   * The entry's row and state, once what time has done to it by itself is
   * saved and logged (`settle`). Whatever the caller goes on to do is then
   * logged after it.
   */
  #load(id: string, clock: LockClock): { row: StoredEntry; state: LockState } | undefined {
    const row = this.#get(id);
    if (!row) return undefined;
    const state = this.#stateOf(row);
    const settled = settleLock(state, clock);
    if (settled === state) return { row, state };
    this.#apply(row, state, settled, clock, true);
    const saved = this.#get(id);
    return saved && { row: saved, state: settled };
  }

  /**
   * The state after `action`, if the lock rules allow it. A refusal because
   * the entry is blocked or locked is logged before it is thrown.
   */
  #decide(row: SummaryRow, state: LockState, action: EntryAction, clock: LockClock): LockState {
    const decision = decide(state, action, clock);
    if (decision.allowed) return decision.state;
    if (decision.status === 423) this.#record(row, clock, refusalOf(state, action));
    throw new LockRefusalError(decision);
  }

  /**
   * Saves `next` as the entry's state, with the log's lines for the change
   * from `before`. `byItself` says that time made the change, not the owner.
   * The pending step is kept only once both are saved.
   */
  #apply(
    row: StoredEntry,
    before: LockState,
    next: LockState,
    clock: LockClock,
    byItself = false,
  ): EntrySummary {
    const saved = this.#transaction(() => {
      const saved = this.#save(row, next);
      this.#record(saved, clock, changesBetween(before, next, byItself));
      return saved;
    });
    if (next.pending) this.#pending.set(row.id, next.pending);
    else this.#pending.delete(row.id);
    this.#unsettled.delete(row.id);
    return toSummary(saved, next, clock);
  }

  /**
   * Writes `next` to the entry's row, if it differs from what the row holds.
   * The schedule, the lock and the on/off state are part of the associated
   * data, so a change to any of them decrypts the text under the old ones
   * and seals it again under the new. An entry whose schedule or lock was
   * edited in the database file therefore fails here instead of taking the
   * change.
   */
  #save(row: StoredEntry, next: LockState): SummaryRow {
    const scheduleJson = JSON.stringify(next.schedule);
    const lockJson = JSON.stringify(next.lock);
    if (
      scheduleJson === row.schedule &&
      lockJson === row.lock &&
      next.on === (row.lock_on === 1)
    ) {
      return row;
    }
    const sealed = encryptText(
      this.#key,
      this.#decrypt(row),
      entryAad(row.id, scheduleJson, lockJson, next.on),
    );
    return this.#db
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

  /** Adds a line to the log for each of `events`, which happened to `entry` at `clock.now`. */
  #record(
    entry: { id: string; name: string },
    clock: LockClock,
    events: readonly ActivityEvent[],
  ): void {
    const { id, name } = entry;
    for (const event of events) this.#activity.record(clock.now, event, { id, name });
  }

  /** Runs `work` so that everything it writes is saved together, or none of it is. */
  #transaction<T>(work: () => T): T {
    this.#db.exec("BEGIN");
    try {
      const result = work();
      this.#db.exec("COMMIT");
      return result;
    } catch (err) {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw err;
    }
  }

  #get(id: string): StoredEntry | undefined {
    return this.#db
      .prepare(`SELECT ${STORED_COLUMNS} FROM entries WHERE id = ?`)
      .get(id) as StoredEntry | undefined;
  }

  #decrypt(row: StoredEntry): string {
    return decryptText(this.#key, sealedOf(row), aadOf(row));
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

/**
 * The state a new entry starts in with `schedule` and `lock`: off, whatever
 * its lock, unless `on` says that it arrives on, as a restored entry can.
 * Throws LockRefusalError for a lock that cannot be set now.
 */
function newEntryState(
  schedule: Schedule,
  lock: Lock,
  clock: LockClock,
  on = false,
): LockState {
  const scheduled = allowed(decide(NO_LOCK, { type: "setSchedule", schedule }, clock));
  const locked = allowed(decide(scheduled, { type: "setLock", lock }, clock));
  // Turned on last: an entry with no lock takes another lock type only while
  // it is off.
  return on ? allowed(decide(locked, { type: "turnOn" }, clock)) : locked;
}

/** How many of `entries` are on. */
function countOn(entries: readonly NewEntry[]): number {
  return entries.filter((entry) => entry.state.on).length;
}

function sealedOf(row: StoredEntry): Sealed {
  return { nonce: row.nonce, ciphertext: row.ciphertext, tag: row.tag };
}

/** The associated data the row's text is sealed under. */
function aadOf(row: SummaryRow): Buffer {
  return entryAad(row.id, row.schedule, row.lock, row.lock_on === 1);
}

function stateOf(row: SummaryRow): LockState {
  try {
    return {
      schedule: parseSchedule(JSON.parse(row.schedule)),
      lock: parseLock(JSON.parse(row.lock)),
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
