import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const DATABASE_FILE_NAME = "coldbox.db";

/**
 * Schema changes, oldest first. SQLite's `user_version` records how many have
 * run, and each one runs once, in its own transaction. Never edit one that has
 * shipped; add a new one instead.
 */
const MIGRATIONS: readonly string[] = [
  // Entry names are stored in the clear: they are never hidden. The text is
  // stored only as AES-256-GCM ciphertext (crypto.ts, entries.ts).
  `CREATE TABLE entries (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     nonce BLOB NOT NULL,
     ciphertext BLOB NOT NULL,
     tag BLOB NOT NULL,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   ) STRICT`,
  // Each entry's lock, as JSON (locks.ts), and whether it is on. Both are
  // bound to the ciphertext as associated data (entries.ts), so editing them
  // here leaves the entry undecryptable rather than unlocked.
  `ALTER TABLE entries ADD COLUMN lock TEXT NOT NULL DEFAULT '{"type":"none"}';
   ALTER TABLE entries ADD COLUMN lock_on INTEGER NOT NULL DEFAULT 0 CHECK (lock_on IN (0, 1));`,
  // Each entry's schedule, as JSON (locks.ts): when it is blocked while it is
  // on. It is bound to the ciphertext like the lock. Schedule locks saved
  // before this are converted once the key is loaded
  // (EntryStore.convertScheduleLocks).
  `ALTER TABLE entries ADD COLUMN schedule TEXT NOT NULL DEFAULT '{"type":"always"}'`,
];

/** Opens (creating if needed) the SQLite database in `dataDir` and brings its schema up to date. */
export function openDatabase(dataDir: string): DatabaseSync {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, DATABASE_FILE_NAME));
  try {
    // Overwrite deleted rows with zeros. Otherwise a deleted entry's
    // ciphertext stays in the file's free pages, next to the key that
    // decrypts it.
    db.exec("PRAGMA secure_delete = ON");
    migrate(db);
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

function migrate(db: DatabaseSync): void {
  const { user_version: version } = db.prepare("PRAGMA user_version").get() as {
    user_version: number;
  };
  if (version > MIGRATIONS.length) {
    throw new Error(
      `The database schema is version ${version}, newer than the ${MIGRATIONS.length} ` +
        "this version of Coldbox knows. Refusing to start rather than risk damaging it.",
    );
  }
  for (const [index, sql] of MIGRATIONS.entries()) {
    if (index < version) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(sql);
      db.exec(`PRAGMA user_version = ${index + 1}`);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
}
