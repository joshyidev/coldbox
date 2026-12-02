import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { DATABASE_FILE_NAME, openDatabase } from "./db.ts";
import { countEntries, EntryStore, type EntryStoreOptions } from "./entries.ts";
import { loadOrCreateKey, MissingKeyError, type StoredKey } from "./key.ts";

export interface Storage {
  db: DatabaseSync;
  key: StoredKey;
  entries: EntryStore;
  /** How many entries had a schedule lock, from before schedules existed, and were converted. */
  convertedScheduleLocks: number;
}

/**
 * Opens the database and the encryption key in `dataDir`.
 *
 * A missing key file is generated only while the database holds no entries.
 * If entries exist, this throws instead: a new key could not decrypt them,
 * and starting anyway would make them look lost.
 *
 * Entries still holding a schedule lock are converted here, because sealing
 * them again under their new schedule and lock takes the key.
 */
export async function openStorage(
  dataDir: string,
  options: EntryStoreOptions = {},
): Promise<Storage> {
  const db = openDatabase(dataDir);
  try {
    const entryCount = countEntries(db);
    let key: StoredKey;
    try {
      key = await loadOrCreateKey(dataDir, { allowCreate: entryCount === 0 });
    } catch (err) {
      if (!(err instanceof MissingKeyError)) throw err;
      throw new Error(
        `${path.resolve(dataDir, DATABASE_FILE_NAME)} holds ${entryCount} ` +
          `encrypted ${entryCount === 1 ? "entry" : "entries"}, but the key file ` +
          `${err.path} is missing. Refusing to start rather than generate a new key, ` +
          "which could not decrypt them. Put the original key file back.",
        { cause: err },
      );
    }
    const entries = new EntryStore(db, key.key, options);
    return { db, key, entries, convertedScheduleLocks: entries.convertScheduleLocks() };
  } catch (err) {
    db.close();
    throw err;
  }
}
