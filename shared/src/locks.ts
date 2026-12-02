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

/**
 * Turned off by typing a string of random words that the server shows. Each
 * attempt gets new words.
 */
export interface RandomTextLock {
  type: "randomText";
  /** How many words each challenge has. */
  words: number;
}

/**
 * Turned off when a set wait has passed since the owner asked to turn it off.
 * The wait runs on the server's monotonic clock, so changing the system clock
 * does not shorten it, and a restart cancels it.
 */
export interface DelayLock {
  type: "delay";
  /** Length of the wait, in minutes. */
  minutes: number;
}

export type Lock = NoLock | ScheduleLock | UntilLock | RandomTextLock | DelayLock;
export type LockType = Lock["type"];

/** Most windows one schedule can have. */
export const SCHEDULE_MAX_WINDOWS = 50;
/** Most words a random text lock can ask for. */
export const RANDOM_TEXT_MAX_WORDS = 100;
/** Longest wait a delay lock can have, in minutes: 30 days. */
export const DELAY_MAX_MINUTES = 30 * 24 * 60;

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
  /**
   * Whether the owner can start turning the lock off now. A schedule lock
   * then turns off at once (inside a window), a random text lock once a
   * challenge's words are typed, and a delay lock once its wait has passed.
   * An until-date lock is never turned off by hand.
   */
  canTurnOff: boolean;
  /** Whether the lock can be turned back on without new settings. */
  canTurnOn: boolean;
  /**
   * ISO 8601 time at which `unlocked` next changes by itself: a window opens
   * or closes, the date passes, or a delay lock's running wait ends. Absent
   * when it does not change without the owner, so for a delay lock that is
   * on, it is present exactly while the wait runs.
   */
  changesAt?: string;
}
