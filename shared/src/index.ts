// Types and constants shared by the server and the web frontend.
// The lock type definitions will live here (implementation plan, step 4).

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
}

/** An entry with its decrypted text, as returned by a reveal request. */
export interface RevealedEntry extends EntrySummary {
  text: string;
}

export interface ListEntriesResponse {
  entries: EntrySummary[];
}

export interface CreateEntryRequest {
  name: string;
  text: string;
}

/** Fields left out stay as they are; at least one must be given. */
export interface UpdateEntryRequest {
  name?: string;
  text?: string;
}

/** Body of every API error response. */
export interface ErrorResponse {
  error: string;
}
