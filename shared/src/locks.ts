// Lock settings and state. The server decides every rule (server/src/locks.ts);
// the frontend only displays these.

/** Day of the week, 0 = Sunday … 6 = Saturday, as in `Date.prototype.getDay`. */
export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export const WEEKDAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

/**
 * A recurring window, on wall-clock time in the server's time zone. A window
 * that ends at or before its start runs past midnight into the next day, so
 * 22:00–02:00 on Monday lasts until 02:00 on Tuesday. Equal start and end
 * times mean 24 hours.
 */
export interface ScheduleWindow {
  /** The days the window starts on. */
  days: Weekday[];
  /** "HH:MM", 24-hour. */
  start: string;
  /** "HH:MM", 24-hour. */
  end: string;
}

export interface NoLock {
  type: "none";
}

/** Unlocked inside any of its windows. */
export interface ScheduleLock {
  type: "schedule";
  windows: ScheduleWindow[];
}

/** Locked until a date and time, then off by itself. */
export interface UntilLock {
  type: "until";
  /** ISO 8601 instant. */
  until: string;
}

export type Lock = NoLock | ScheduleLock | UntilLock;
export type LockType = Lock["type"];

/** Most windows one schedule can have. */
export const SCHEDULE_MAX_WINDOWS = 50;

/** A lock's state at one moment, as the server worked it out. */
export interface LockStatus {
  /** Whether the lock is on. An entry with no lock is always off. */
  on: boolean;
  /**
   * Whether the entry is unlocked: its text can be revealed or edited, and
   * the entry deleted or its lock loosened. True when the lock is off, or
   * inside a window of a schedule lock that is on.
   */
  unlocked: boolean;
  /** Whether the lock can be turned off now. */
  canTurnOff: boolean;
  /** Whether the lock can be turned back on without new settings. */
  canTurnOn: boolean;
  /**
   * ISO 8601 time at which `unlocked` next changes by itself: a window opens
   * or closes, or the date passes. Absent when it does not change without
   * the owner.
   */
  changesAt?: string;
}
