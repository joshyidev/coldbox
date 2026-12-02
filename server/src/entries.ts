import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { EntrySummary, RevealedEntry } from "@coldbox/shared";
import { decryptText, encryptText, type Sealed } from "./crypto.ts";

interface SummaryRow {
  id: string;
  name: string;
  created_at: number;
  updated_at: number;
}

interface FullRow extends SummaryRow {
  nonce: Uint8Array;
  ciphertext: Uint8Array;
  tag: Uint8Array;
}

/**
 * Associated data bound to an entry's ciphertext. Binding the id means a
 * ciphertext copied onto another row fails to decrypt instead of showing up
 * under the wrong entry. Step 4 adds the lock and its on/off state here.
 */
function entryAad(id: string): Buffer {
  return Buffer.from(`coldbox/entry/v1/${id}`, "utf8");
}

/**
 * Reads and writes entries. Text goes into the database only as AES-256-GCM
 * ciphertext; names and timestamps are stored in the clear.
 */
export class EntryStore {
  readonly #db: DatabaseSync;
  readonly #key: Uint8Array;
  readonly #now: () => number;

  constructor(db: DatabaseSync, key: Uint8Array, now: () => number = Date.now) {
    this.#db = db;
    this.#key = key;
    this.#now = now;
  }

  count(): number {
    return countEntries(this.#db);
  }

  /** Every entry without its text, sorted by name. */
  list(): EntrySummary[] {
    const rows = this.#db
      .prepare(
        `SELECT id, name, created_at, updated_at FROM entries
         ORDER BY name COLLATE NOCASE, created_at`,
      )
      .all() as unknown as SummaryRow[];
    return rows.map(toSummary);
  }

  create(name: string, text: string): EntrySummary {
    const id = randomUUID();
    const now = this.#now();
    const sealed = encryptText(this.#key, text, entryAad(id));
    this.#db
      .prepare(
        `INSERT INTO entries (id, name, nonce, ciphertext, tag, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, name.trim(), sealed.nonce, sealed.ciphertext, sealed.tag, now, now);
    return toSummary({ id, name: name.trim(), created_at: now, updated_at: now });
  }

  /** The entry with its decrypted text, or undefined if there is no such entry. */
  reveal(id: string): RevealedEntry | undefined {
    const row = this.#db
      .prepare(
        `SELECT id, name, nonce, ciphertext, tag, created_at, updated_at
         FROM entries WHERE id = ?`,
      )
      .get(id) as FullRow | undefined;
    if (!row) return undefined;
    const sealed: Sealed = { nonce: row.nonce, ciphertext: row.ciphertext, tag: row.tag };
    return { ...toSummary(row), text: decryptText(this.#key, sealed, entryAad(row.id)) };
  }

  /**
   * Renames the entry, replaces its text, or both. A new text is encrypted
   * under a fresh nonce. Returns undefined if there is no such entry.
   */
  update(id: string, changes: { name?: string; text?: string }): EntrySummary | undefined {
    const assignments = ["updated_at = ?"];
    const values: (string | number | Uint8Array)[] = [this.#now()];
    if (changes.name !== undefined) {
      assignments.push("name = ?");
      values.push(changes.name.trim());
    }
    if (changes.text !== undefined) {
      const sealed = encryptText(this.#key, changes.text, entryAad(id));
      assignments.push("nonce = ?", "ciphertext = ?", "tag = ?");
      values.push(sealed.nonce, sealed.ciphertext, sealed.tag);
    }
    const row = this.#db
      .prepare(
        `UPDATE entries SET ${assignments.join(", ")} WHERE id = ?
         RETURNING id, name, created_at, updated_at`,
      )
      .get(...values, id) as SummaryRow | undefined;
    return row && toSummary(row);
  }

  /** Returns false if there was no such entry. */
  delete(id: string): boolean {
    const result = this.#db.prepare("DELETE FROM entries WHERE id = ?").run(id);
    return result.changes > 0;
  }
}

export function countEntries(db: DatabaseSync): number {
  const row = db.prepare("SELECT count(*) AS n FROM entries").get() as { n: number };
  return row.n;
}

function toSummary(row: SummaryRow): EntrySummary {
  return {
    id: row.id,
    name: row.name,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}
