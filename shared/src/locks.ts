// Schedule and lock settings, and an entry's state under them. The server
// decides every rule (server/src/locks.ts); the frontend only displays these.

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
 * A recurring stretch of the week, on wall-clock time in the server's time
 * zone. One that ends at or before its start runs past midnight into the next
 * day, so 22:00–02:00 on Monday lasts until 02:00 on Tuesday. Equal start and
 * end times mean 24 hours.
 */
export interface TimeRange {
  /** The days the range starts on. */
  days: Weekday[];
  /** "HH:MM", 24-hour. */
  start: string;
  /** "HH:MM", 24-hour. */
  end: string;
}

/**
 * When an entry that is on is blocked: at all times, or inside any of a
 * weekly set of blocks. A weekly schedule with no blocks never blocks.
 */
export type Schedule = { type: "always" } | { type: "weekly"; blocks: TimeRange[] };
export type ScheduleType = Schedule["type"];

/** Never locked: the entry can be turned off at any time. */
export interface NoLock {
  type: "none";
}

/**
 * Locked by the hour. In mode "lock" the entry is locked inside the range,
 * and in mode "unlock" it is locked outside it.
 */
export interface TimeRangeLock extends TimeRange {
  type: "timeRange";
  mode: "lock" | "unlock";
}

/**
 * Locked until a date and time. When it passes, the entry turns off by
 * itself and the lock is over: the entry has no lock from then on. A date
 * that passes while the entry is off ends the lock the same way.
 */
export interface UntilLock {
  type: "until";
  /** ISO 8601 instant. */
  until: string;
}

/**
 * The entry is turned off by typing a string of random words that the server
 * shows. Each attempt gets new words.
 */
export interface RandomTextLock {
  type: "randomText";
  /** How many words each challenge has. */
  words: number;
}

/**
 * The entry turns off when a set wait has passed since the owner asked to
 * turn it off. The wait runs on the server's monotonic clock, so changing the
 * system clock does not shorten it, and a restart cancels it.
 */
export interface DelayLock {
  type: "delay";
  /** Length of the wait, in minutes. */
  minutes: number;
}

export type Lock = NoLock | TimeRangeLock | UntilLock | RandomTextLock | DelayLock;
export type LockType = Lock["type"];

/**
 * Most blocks one weekly schedule can have. A schedule lock from before
 * schedules existed converts to at most 7 × 52 blocks (server/src/legacy.ts).
 */
export const SCHEDULE_MAX_BLOCKS = 500;
/** Most words a random text lock can ask for. */
export const RANDOM_TEXT_MAX_WORDS = 100;
/** Longest wait a delay lock can have, in minutes: 30 days. */
export const DELAY_MAX_MINUTES = 30 * 24 * 60;

/** An entry's state at one moment, as the server worked it out. */
export interface EntryStatus {
  /** Whether the entry is on. While it is off, it is neither blocked nor locked. */
  on: boolean;
  /**
   * Whether the text is withheld: it cannot be revealed or edited. True
   * while the entry is on and its schedule covers the current time.
   */
  blocked: boolean;
  /**
   * Whether the entry cannot be turned off, loosened or deleted. True while
   * the entry is on and its lock's condition is not met.
   */
  locked: boolean;
  /**
   * Whether the owner can start turning the entry off now. It then turns
   * off at once with no lock or in a time range lock's unlocked hours, once
   * a challenge's words are typed with a random text lock, and once the wait
   * has passed with a delay lock. An until-date lock is never turned off by
   * hand.
   */
  canTurnOff: boolean;
  /**
   * ISO 8601 time at which `blocked` next changes by itself: a scheduled
   * block starts or ends, or the entry turns off because its date passes or
   * its running wait ends. Absent when it does not change without the owner.
   */
  blockChangesAt?: string;
  /**
   * ISO 8601 time at which `locked` next changes by itself: a time range's
   * locked hours start or end, the date passes, or a delay lock's running
   * wait ends. Absent when it does not change without the owner, so for a
   * delay lock on an entry that is on, it is present exactly while the wait
   * runs.
   */
  lockChangesAt?: string;
}
