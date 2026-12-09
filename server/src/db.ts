import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const DATABASE_FILE_NAME = "coldbox.db";

/**
 * The one table. Entry names are stored in the clear: they are never hidden.
 * The text is stored only as AES-256-GCM ciphertext (crypto.ts, entries.ts).
 *
 * The schedule and the lock are JSON (locks.ts), and `lock_on` is whether the
 * entry is on. All three are bound to the ciphertext as associated data
 * (entries.ts), so editing them here leaves the entry undecryptable rather
 * than readable.
 */
const SCHEMA = `CREATE TABLE IF NOT EXISTS entries (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  nonce BLOB NOT NULL,
  ciphertext BLOB NOT NULL,
  tag BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  schedule TEXT NOT NULL,
  lock TEXT NOT NULL,
  lock_on INTEGER NOT NULL CHECK (lock_on IN (0, 1))
) STRICT`;

/** Opens the SQLite database in `dataDir`, creating it and its table if needed. */
export function openDatabase(dataDir: string): DatabaseSync {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, DATABASE_FILE_NAME));
  try {
    // Overwrite deleted rows with zeros. Otherwise a deleted entry's
    // ciphertext stays in the file's free pages, next to the key that
    // decrypts it.
    db.exec("PRAGMA secure_delete = ON");
    db.exec(SCHEMA);
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}
