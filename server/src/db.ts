import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const DATABASE_FILE_NAME = "coldbox.db";

/**
 * The entries. Their names are stored in the clear: they are never hidden.
 * The text is stored only as AES-256-GCM ciphertext (crypto.ts, entries.ts).
 *
 * The schedule and the lock are JSON (locks.ts), and `lock_on` is whether the
 * entry is on. All three are bound to the ciphertext as associated data
 * (entries.ts), so editing them here leaves the entry undecryptable rather
 * than readable.
 */
const ENTRIES = `CREATE TABLE IF NOT EXISTS entries (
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

/**
 * The activity log (activity.ts): a line for each thing that happened, with
 * the entry's name as it was then and the event as JSON. A line about no
 * single entry has no entry id or name.
 *
 * The log is append-only: the triggers refuse any statement that would change
 * or remove a line. The one way a line goes is with every other, when the
 * owner clears the log (`clearActivity`). AUTOINCREMENT never gives a removed
 * line's id to a new one, so the ids keep counting up after a clear.
 */
const ACTIVITY = `CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  entry_id TEXT,
  entry_name TEXT,
  event TEXT NOT NULL
) STRICT;
CREATE TRIGGER IF NOT EXISTS activity_no_update BEFORE UPDATE ON activity
BEGIN
  SELECT RAISE(ABORT, 'The activity log is append-only.');
END`;

const ACTIVITY_NO_DELETE = `CREATE TRIGGER IF NOT EXISTS activity_no_delete BEFORE DELETE ON activity
BEGIN
  SELECT RAISE(ABORT, 'The activity log is append-only.');
END`;

/**
 * Removes every line of the activity log. The trigger that refuses a DELETE
 * is lifted for this one statement and put back in the same transaction, so
 * the log is either emptied with the trigger in place again, or left as it
 * was.
 */
export function clearActivity(db: DatabaseSync): void {
  db.exec("BEGIN");
  try {
    db.exec("DROP TRIGGER IF EXISTS activity_no_delete");
    db.exec("DELETE FROM activity");
    db.exec(ACTIVITY_NO_DELETE);
    db.exec("COMMIT");
  } catch (err) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw err;
  }
}

/** Opens the SQLite database in `dataDir`, creating it and its tables if needed. */
export function openDatabase(dataDir: string): DatabaseSync {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, DATABASE_FILE_NAME));
  try {
    // Overwrite deleted rows with zeros. Otherwise a deleted entry's
    // ciphertext stays in the file's free pages, next to the key that
    // decrypts it.
    db.exec("PRAGMA secure_delete = ON");
    db.exec(ENTRIES);
    db.exec(ACTIVITY);
    db.exec(ACTIVITY_NO_DELETE);
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}
