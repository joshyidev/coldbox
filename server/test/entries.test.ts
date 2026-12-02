import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { DecryptionError } from "../src/crypto.ts";
import { DATABASE_FILE_NAME, openDatabase } from "../src/db.ts";
import { EntryStore } from "../src/entries.ts";
import { useTempDataDir } from "./helpers.ts";

const dataDir = useTempDataDir("coldbox-entries-");

function openStore(now?: () => number): { db: DatabaseSync; store: EntryStore } {
  const db = openDatabase(dataDir.path);
  return { db, store: new EntryStore(db, randomBytes(32), now) };
}

test("adds, lists, reveals, edits, renames and deletes an entry", () => {
  let clock = Date.parse("2026-12-01T10:00:00Z");
  const { db, store } = openStore(() => clock);
  try {
    const created = store.create("  Bank  ", "first password");
    assert.equal(created.name, "Bank", "names are trimmed");
    assert.equal(created.createdAt, "2026-12-01T10:00:00.000Z");
    assert.equal(created.updatedAt, created.createdAt);
    assert.equal("text" in created, false);

    assert.deepEqual(store.list(), [created]);
    assert.equal(store.reveal(created.id)?.text, "first password");

    clock += 60_000;
    const edited = store.update(created.id, { text: "second password\nwith a second line" });
    assert.equal(edited?.updatedAt, "2026-12-01T10:01:00.000Z");
    assert.equal(edited?.createdAt, created.createdAt);
    assert.equal(store.reveal(created.id)?.text, "second password\nwith a second line");

    const renamed = store.update(created.id, { name: "Bank (joint)" });
    assert.equal(renamed?.name, "Bank (joint)");
    assert.equal(store.reveal(created.id)?.text, "second password\nwith a second line");

    assert.equal(store.delete(created.id), true);
    assert.equal(store.reveal(created.id), undefined);
    assert.deepEqual(store.list(), []);
  } finally {
    db.close();
  }
});

test("unknown ids are reported, not created", () => {
  const { db, store } = openStore();
  try {
    assert.equal(store.reveal("missing"), undefined);
    assert.equal(store.update("missing", { name: "x", text: "y" }), undefined);
    assert.equal(store.delete("missing"), false);
    assert.equal(store.count(), 0);
  } finally {
    db.close();
  }
});

test("lists entries by name, ignoring case", () => {
  const { db, store } = openStore();
  try {
    for (const name of ["delta", "Bravo", "alpha", "Charlie"]) store.create(name, "x");
    assert.deepEqual(
      store.list().map((e) => e.name),
      ["alpha", "Bravo", "Charlie", "delta"],
    );
  } finally {
    db.close();
  }
});

test("the database file never contains entry text", async () => {
  const texts = [
    "plaintext-marker-kept",
    "plaintext-marker-before-edit",
    "plaintext-marker-after-edit",
    "plaintext-marker-deleted",
  ];
  const { db, store } = openStore();
  const kept = store.create("Kept", texts[0]!);
  const edited = store.create("Edited", texts[1]!);
  store.update(edited.id, { text: texts[2]! });
  const deleted = store.create("Deleted", texts[3]!);
  const deletedCiphertext = db
    .prepare("SELECT ciphertext FROM entries WHERE id = ?")
    .get(deleted.id) as { ciphertext: Uint8Array };
  store.delete(deleted.id);
  assert.equal(store.reveal(kept.id)?.text, texts[0]);
  db.close();

  // Names are stored in the clear, so finding one shows the scan below sees
  // row data.
  const mainFile = await readFile(path.join(dataDir.path, DATABASE_FILE_NAME));
  assert.equal(mainFile.includes(Buffer.from("Kept")), true);

  // Read every file SQLite left in the directory (the database and any
  // journal), not just the main file.
  const files = await readdir(dataDir.path);
  for (const file of files) {
    const bytes = await readFile(path.join(dataDir.path, file));
    for (const text of texts) {
      assert.equal(bytes.includes(Buffer.from(text, "utf8")), false, `${file} contains "${text}"`);
    }
    // secure_delete zeroes the deleted row instead of leaving its ciphertext
    // in a free page.
    assert.equal(bytes.includes(Buffer.from(deletedCiphertext.ciphertext)), false);
  }
});

test("a ciphertext moved onto another entry fails to decrypt", () => {
  const { db, store } = openStore();
  try {
    const a = store.create("A", "text of A");
    const b = store.create("B", "text of B");
    db.prepare(
      `UPDATE entries SET (nonce, ciphertext, tag) =
         (SELECT nonce, ciphertext, tag FROM entries WHERE id = ?)
       WHERE id = ?`,
    ).run(a.id, b.id);

    assert.throws(() => store.reveal(b.id), DecryptionError);
    assert.equal(store.reveal(a.id)?.text, "text of A");
  } finally {
    db.close();
  }
});
