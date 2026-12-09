// The activity log: an append-only history of what happened to the entries,
// kept so that an attempt to get past a block or a lock is on the record. A
// line holds the time, the entry's name as it was then and the event. It
// never holds entry text. The owner can clear the log, which removes every
// line at once.

import type { DatabaseSync } from "node:sqlite";
import { ACTIVITY_PAGE_SIZE, type ActivityEvent, type ActivityLine } from "@coldbox/shared";
import { clearActivity } from "./db.ts";
import { summarizeSchedule, type EntryAction, type LockState } from "./locks.ts";

interface ActivityRow {
  id: number;
  at: number;
  entry_id: string | null;
  entry_name: string | null;
  /** The event as JSON. */
  event: string;
}

/**
 * Writes and reads the log's lines. There is no way to change one, or to
 * remove one by itself: the table's triggers refuse it (db.ts). Clearing the
 * log removes them all.
 */
export class ActivityLog {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  /**
   * Adds a line for `event`, which happened at `at` (epoch milliseconds) to
   * `entry`. Left out, the line is about no single entry.
   */
  record(at: number, event: ActivityEvent, entry?: { id: string; name: string }): void {
    this.#db
      .prepare("INSERT INTO activity (at, entry_id, entry_name, event) VALUES (?, ?, ?, ?)")
      .run(at, entry?.id ?? null, entry?.name ?? null, JSON.stringify(event));
  }

  /**
   * The newest lines first: at most `limit` of them, all written before the
   * line with id `before` if that is given. `more` says whether older lines
   * remain.
   */
  list({ before, limit = ACTIVITY_PAGE_SIZE }: { before?: number; limit?: number } = {}): {
    lines: ActivityLine[];
    more: boolean;
  } {
    const select = "SELECT id, at, entry_id, entry_name, event FROM activity";
    const newestFirst = "ORDER BY id DESC LIMIT ?";
    // One more than asked for, to learn whether older lines remain.
    const rows = (
      before === undefined
        ? this.#db.prepare(`${select} ${newestFirst}`).all(limit + 1)
        : this.#db.prepare(`${select} WHERE id < ? ${newestFirst}`).all(before, limit + 1)
    ) as unknown as ActivityRow[];
    return { lines: rows.slice(0, limit).map(toLine), more: rows.length > limit };
  }

  /** Removes every line. Nothing is kept of them, and no line says that they went. */
  clear(): void {
    clearActivity(this.#db);
  }
}

function toLine(row: ActivityRow): ActivityLine {
  return {
    id: row.id,
    at: new Date(row.at).toISOString(),
    ...(row.entry_id !== null &&
      row.entry_name !== null && { entry: { id: row.entry_id, name: row.entry_name } }),
    event: JSON.parse(row.event) as ActivityEvent,
  };
}

/**
 * The lines for an entry's state going from `before` to `after`. `byItself`
 * says that time made the change and not the owner: a delay lock's wait
 * ended, or an until-date lock's date passed (`settleLock`).
 */
export function changesBetween(
  before: LockState,
  after: LockState,
  byItself = false,
): ActivityEvent[] {
  const lockChanged = JSON.stringify(before.lock) !== JSON.stringify(after.lock);
  if (byItself) {
    if (before.on && !after.on) {
      return [{ type: "turnedOff", by: before.lock.type === "until" ? "date" : "wait" }];
    }
    return lockChanged ? [{ type: "lockEnded" }] : [];
  }

  const events: ActivityEvent[] = [];
  if (JSON.stringify(before.schedule) !== JSON.stringify(after.schedule)) {
    events.push({
      type: "scheduleChanged",
      from: summarizeSchedule(before.schedule),
      to: summarizeSchedule(after.schedule),
    });
  }
  if (lockChanged) events.push({ type: "lockChanged", from: before.lock, to: after.lock });
  if (!before.on && after.on) events.push({ type: "turnedOn" });
  if (before.on && !after.on) {
    // Only a random text lock's entry is turned off by typing words.
    events.push({ type: "turnedOff", by: before.lock.type === "randomText" ? "words" : "owner" });
  }
  const waited = before.pending?.type === "wait";
  if (!waited && after.pending?.type === "wait" && after.lock.type === "delay") {
    events.push({ type: "waitStarted", minutes: after.lock.minutes });
  }
  if (waited && after.on && after.pending?.type !== "wait") events.push({ type: "waitCancelled" });
  return events;
}

/**
 * The lines for `action` being refused because the entry is blocked or
 * locked. `state` is the entry's state when it was asked for.
 */
export function refusalOf(state: LockState, action: EntryAction): ActivityEvent[] {
  switch (action.type) {
    case "reveal":
    case "editText":
    case "setLock":
    case "setSchedule":
      return [{ type: "refused", action: action.type }];
    case "turnOff":
      // With a challenge's words on screen, the request was an answer to them.
      return [
        state.pending?.type === "challenge"
          ? { type: "challengeFailed" }
          : { type: "refused", action: "turnOff" },
      ];
    case "rename":
    case "delete":
    case "turnOn":
    case "startChallenge":
      // Neither a block nor a lock ever refuses these.
      return [];
  }
}
