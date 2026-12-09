// The activity log: what happened to the entries, and when. The server writes
// every line (server/src/activity.ts); the frontend only displays them.

import type { Lock } from "./locks.js";

/**
 * A schedule as a log line keeps it: how much of the week it blocks, in
 * minutes, rather than the blocks themselves.
 */
export type ScheduleSummary = { type: "always" } | { type: "weekly"; minutes: number };

/** A request that is refused while the entry is blocked or locked. */
export type RefusedAction = "reveal" | "editText" | "turnOff" | "setLock" | "setSchedule";

/** What one line of the log records. None of it is ever entry text. */
export type ActivityEvent =
  /**
   * `restored` marks an entry that a restore brought in from a backup file.
   * One that arrived on has a `turnedOn` line after it.
   */
  | { type: "added"; restored?: true }
  /** The text was sent to the page, to be shown, copied or edited. */
  | { type: "revealed" }
  | { type: "textEdited" }
  /** The line carries the new name; `from` is the one before. */
  | { type: "renamed"; from: string }
  | { type: "deleted" }
  | { type: "turnedOn" }
  /**
   * By the owner, at once or by typing a challenge's words; or by itself,
   * when a delay lock's wait ended or an until-date lock's date passed. The
   * date passing also ends the lock.
   */
  | { type: "turnedOff"; by: "owner" | "words" | "wait" | "date" }
  /** The owner asked to turn off an entry with a delay lock. */
  | { type: "waitStarted"; minutes: number }
  /** A running wait was dropped: the entry was turned back on, or its lock was set again. */
  | { type: "waitCancelled" }
  | { type: "lockChanged"; from: Lock; to: Lock }
  /** An until-date lock's date passed while the entry was off, which leaves it with no lock. */
  | { type: "lockEnded" }
  | { type: "scheduleChanged"; from: ScheduleSummary; to: ScheduleSummary }
  /** A request was refused because the entry was blocked or locked. */
  | { type: "refused"; action: RefusedAction }
  /** The words typed for a random text lock did not match. */
  | { type: "challengeFailed" }
  /** A backup file of every entry was made and sent. The line is about no single entry. */
  | { type: "backedUp"; entries: number }
  /**
   * A backup file was restored: `added` of its entries came in as new
   * entries, each with a line of its own, and `unreadable` of them could not
   * be read and were left out. The line is about no single entry.
   */
  | { type: "restored"; added: number; unreadable: number };

export interface ActivityLine {
  /** Counts up in the order the lines were written. */
  id: number;
  /** ISO 8601 timestamp. */
  at: string;
  /**
   * The entry the line is about, under the name it had then. A deleted
   * entry's lines stay. Absent for a line that is about no single entry.
   */
  entry?: { id: string; name: string };
  event: ActivityEvent;
}

/** How many lines a request for the log returns unless it asks for another number. */
export const ACTIVITY_PAGE_SIZE = 100;
/** The most lines one request for the log can ask for. */
export const ACTIVITY_PAGE_MAX = 500;

export interface ActivityResponse {
  /** Newest first. */
  lines: ActivityLine[];
  /** Whether the log holds lines older than these. */
  more: boolean;
  /** IANA time zone the server reads schedules and time ranges in. */
  timeZone: string;
}
