// Types and constants shared by the server and the web frontend.

export * from "./locks.js";
export * from "./time.js";

import type { Lock, LockStatus } from "./locks.js";

export interface HealthResponse {
  status: "ok";
}

/** Longest entry name, in characters. Names are stored and shown in the clear. */
export const ENTRY_NAME_MAX_LENGTH = 200;
/** Longest entry text, in characters. */
export const ENTRY_TEXT_MAX_LENGTH = 100_000;

/** An entry without its text. Listing entries never sends their text. */
export interface EntrySummary {
  id: string;
  name: string;
  /** ISO 8601 timestamp. */
  createdAt: string;
  /** ISO 8601 timestamp of the last rename or text edit. */
  updatedAt: string;
  /** The lock's settings. They are not secret, so they are always sent. */
  lock: Lock;
  /** The lock's state when the response was made. */
  status: LockStatus;
}

/** An entry with its decrypted text, as returned by a reveal request. */
export interface RevealedEntry extends EntrySummary {
  text: string;
}

export interface ListEntriesResponse {
  entries: EntrySummary[];
  /** IANA time zone the server evaluates schedule windows in. */
  timeZone: string;
}

export interface CreateEntryRequest {
  name: string;
  text: string;
  /** Left out, the entry has no lock. */
  lock?: Lock;
}

/** Fields left out stay as they are; at least one must be given. */
export interface UpdateEntryRequest {
  name?: string;
  text?: string;
}

/**
 * Sets a new lock, or changes the settings of the current one. The lock is
 * turned on. While the entry is locked, only a tighter lock of the same type
 * is accepted.
 */
export interface SetLockRequest {
  lock: Lock;
}

/**
 * Body of a request to turn a lock off; it may be left out. A schedule lock
 * turns off at once inside a window. A delay lock starts its wait, and turns
 * off when the wait ends. A random text lock needs `answer`.
 */
export interface TurnLockOffRequest {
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
 * A random text lock's challenge: the words to type to turn the lock off.
 * Asking again replaces them with new words.
 */
export interface ChallengeResponse {
  words: string[];
}

/** Body of every API error response. */
export interface ErrorResponse {
  error: string;
  /**
   * Sent when a request is refused because the entry is locked: the ISO 8601
   * time it next unlocks by itself (the next window opens, the date passes,
   * or the wait ends).
   */
  unlocksAt?: string;
}
