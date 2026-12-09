// The backup file. A backup is one file that holds what Coldbox stores of its
// entries: each entry's row, with its text still encrypted, and the key that
// decrypts them. The file has no passphrase, so whoever has it can read the
// entries. The activity log is not part of a backup.
//
// This is the file's form only. Making a backup and restoring one are the
// entry store's work (entries.ts).

import { BACKUP_FILE_EXTENSION, timeZoneOffset } from "@coldbox/shared";
import { NONCE_BYTES, TAG_BYTES } from "./crypto.ts";
import type { StoredEntry } from "./entries.ts";
import { KEY_BYTES } from "./key.ts";

const FORMAT = "coldbox-backup";
const VERSION = 1;

/** What a backup file holds. */
export interface Backup {
  /** When it was made, in epoch milliseconds. */
  madeAt: number;
  /** The key its entries' text is encrypted under. */
  key: Uint8Array;
  /** The entries' rows as they were stored, each still bound to its own id, schedule, lock and on/off state. */
  entries: StoredEntry[];
}

/** Thrown for a file that is not a backup this version can restore; the message says why. */
export class InvalidBackupError extends Error {
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = "InvalidBackupError";
  }
}

/** The backup as the text of a backup file. */
export function writeBackup({ madeAt, key, entries }: Backup): string {
  const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
  const file = {
    format: FORMAT,
    version: VERSION,
    madeAt: new Date(madeAt).toISOString(),
    key: base64(key),
    entries: entries.map((entry) => ({
      id: entry.id,
      name: entry.name,
      createdAt: entry.created_at,
      updatedAt: entry.updated_at,
      schedule: entry.schedule,
      lock: entry.lock,
      on: entry.lock_on === 1,
      nonce: base64(entry.nonce),
      ciphertext: base64(entry.ciphertext),
      tag: base64(entry.tag),
    })),
  };
  return `${JSON.stringify(file)}\n`;
}

/**
 * Reads the text of a backup file. Throws InvalidBackupError unless it is a
 * whole backup in the form `writeBackup` gives it.
 *
 * Whether each entry can be read is not checked here: that its text
 * decrypts, and that its schedule and lock make sense. A restore leaves out
 * the ones that cannot (entries.ts).
 */
export function readBackup(text: string): Backup {
  let file: unknown;
  try {
    file = JSON.parse(text);
  } catch {
    throw notABackup();
  }
  if (!isRecord(file) || file.format !== FORMAT) throw notABackup();
  if (file.version !== VERSION) {
    throw new InvalidBackupError(
      typeof file.version === "number" && file.version > VERSION
        ? "This backup was made by a newer version of Coldbox, which this one cannot read."
        : "This backup is in a form that this version of Coldbox cannot read.",
    );
  }
  const madeAt = typeof file.madeAt === "string" ? Date.parse(file.madeAt) : NaN;
  if (Number.isNaN(madeAt)) throw damaged("it does not say when it was made");
  const key = bytesOf(file.key);
  if (key?.length !== KEY_BYTES) throw damaged("its key is missing or not whole");
  if (!Array.isArray(file.entries)) throw damaged("it has no list of entries");
  return {
    madeAt,
    key,
    entries: file.entries.map((entry, index) => storedEntryOf(entry, index + 1)),
  };
}

/** The entry at place `number` in a backup file's list, as the row it was saved from. */
function storedEntryOf(input: unknown, number: number): StoredEntry {
  const bad = (what: string) => damaged(`entry ${number} ${what}`);
  if (!isRecord(input)) throw bad("is not an entry");
  const { id, name, createdAt, updatedAt, schedule, lock, on } = input;
  if (typeof id !== "string" || id === "") throw bad("has no id");
  if (typeof name !== "string" || !/\S/.test(name)) throw bad("has no name");
  if (!isTime(createdAt) || !isTime(updatedAt)) throw bad("has no dates");
  if (typeof on !== "boolean") throw bad("does not say whether it is on");
  if (typeof schedule !== "string" || typeof lock !== "string") {
    throw bad("has no schedule or no lock");
  }
  const nonce = bytesOf(input.nonce);
  const ciphertext = bytesOf(input.ciphertext);
  const tag = bytesOf(input.tag);
  if (nonce?.length !== NONCE_BYTES || !ciphertext || tag?.length !== TAG_BYTES) {
    throw bad("has no encrypted text, or not all of it");
  }
  return {
    id,
    name,
    created_at: createdAt,
    updated_at: updatedAt,
    schedule,
    lock,
    lock_on: on ? 1 : 0,
    nonce,
    ciphertext,
    tag,
  };
}

/**
 * The name a backup made at `madeAt` is saved under: its wall-clock time in
 * `timeZone`, as in "coldbox-backup-2026-12-08-1432.coldbox".
 */
export function backupFileName(madeAt: number, timeZone: string): string {
  const wall = new Date(madeAt + timeZoneOffset(madeAt, timeZone)).toISOString();
  const stamp = `${wall.slice(0, 10)}-${wall.slice(11, 16).replace(":", "")}`;
  return `coldbox-backup-${stamp}${BACKUP_FILE_EXTENSION}`;
}

function notABackup(): InvalidBackupError {
  return new InvalidBackupError("This file is not a Coldbox backup.");
}

function damaged(what: string): InvalidBackupError {
  return new InvalidBackupError(`This backup file is damaged: ${what}.`);
}

/** The bytes that `value` is the base64 of, or undefined if it is not base64. */
function bytesOf(value: unknown): Buffer | undefined {
  if (typeof value !== "string") return undefined;
  const bytes = Buffer.from(value, "base64");
  // Decoding skips what is not base64, so only text that encodes back to
  // itself was all base64.
  return bytes.toString("base64") === value ? bytes : undefined;
}

/** The latest time a Date can hold, in epoch milliseconds. */
const LATEST_TIME = 8_640_000_000_000_000;

function isTime(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= LATEST_TIME;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
