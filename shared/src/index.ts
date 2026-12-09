// Types and constants shared by the server and the web frontend.

export * from "./activity.js";
export * from "./backup.js";
export * from "./locks.js";
export * from "./time.js";

import type { EntryStatus, Lock, Schedule } from "./locks.js";

export interface HealthResponse {
  status: "ok";
}

/** Longest entry name, in characters. Names are stored and shown in the clear. */
export const ENTRY_NAME_MAX_LENGTH = 200;
/**
 * Longest entry text, in characters. An entry saved under an older, higher
 * limit keeps its text; only a new or edited text has to fit.
 */
export const ENTRY_TEXT_MAX_LENGTH = 500;

/** An entry without its text. Listing entries never sends their text. */
export interface EntrySummary {
  id: string;
  name: string;
  /** ISO 8601 timestamp. */
  createdAt: string;
  /** ISO 8601 timestamp of the last rename or text edit. */
  updatedAt: string;
  /** When the entry is blocked while it is on. */
  schedule: Schedule;
  /** What keeps the entry from being turned off or loosened. */
  lock: Lock;
  /** The entry's state when the response was made. */
  status: EntryStatus;
}

/** An entry with its decrypted text, as returned by a reveal request. */
export interface RevealedEntry extends EntrySummary {
  text: string;
}

export interface ListEntriesResponse {
  entries: EntrySummary[];
  /** IANA time zone the server reads schedules and time ranges in. */
  timeZone: string;
}

export interface CreateEntryRequest {
  name: string;
  text: string;
  /** Left out, the entry has no lock. The entry starts off, whatever its lock. */
  lock?: Lock;
  /** Left out, the entry is blocked at all times while it is on. */
  schedule?: Schedule;
}

/** Fields left out stay as they are; at least one must be given. */
export interface UpdateEntryRequest {
  name?: string;
  text?: string;
}

/**
 * Sets a new lock, or changes the settings of the current one. The entry
 * stays on or off as it was. While the entry is locked, only a tighter lock
 * of the same type is accepted, and an entry with no lock gets another lock
 * type only while it is off.
 */
export interface SetLockRequest {
  lock: Lock;
}

/**
 * Sets when the entry is blocked. The entry stays on or off as it was. While
 * the entry is locked, blocked time can only be added.
 */
export interface SetScheduleRequest {
  schedule: Schedule;
}

/**
 * Body of a request to turn an entry off; it may be left out. With no lock,
 * or in a time range lock's unlocked hours, the entry turns off at once. A
 * delay lock starts its wait, and the entry turns off when the wait ends. A
 * random text lock needs `answer`.
 */
export interface TurnOffRequest {
  /**
   * For a random text lock: the words of the current challenge, typed out
   * and separated by spaces. Right or wrong, the attempt uses up the
   * challenge.
   */
  answer?: string;
}

/** Longest answer to a challenge, in characters. */
export const CHALLENGE_ANSWER_MAX_LENGTH = 10_000;

/**
 * A request header that says which clock a refusal's times are to be written
 * on. "12" asks for the 12-hour clock; without it they are on the 24-hour one.
 */
export const CLOCK_HEADER = "coldbox-clock";

/**
 * A random text lock's challenge: the words to type to turn the entry off.
 * Asking again replaces them with new words.
 */
export interface ChallengeResponse {
  words: string[];
}

/** Body of every API error response. */
export interface ErrorResponse {
  error: string;
  /**
   * Sent when a request is refused because the entry is blocked or locked:
   * the ISO 8601 time at which that next changes by itself (the scheduled
   * block ends, the locked hours end, the date passes, or the wait ends).
   */
  changesAt?: string;
}
