import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { Lock } from "@coldbox/shared";
import { DecryptionError, encryptText } from "../src/crypto.ts";
import { DATABASE_FILE_NAME, openDatabase } from "../src/db.ts";
import { EntryStore, LockRefusalError } from "../src/entries.ts";
import { WORDS } from "../src/words.ts";
import { useTempDataDir } from "./helpers.ts";

const dataDir = useTempDataDir("coldbox-entries-");
const NY = "America/New_York";
const MINUTE = 60_000;

function openStore(
  now?: () => number,
  key: Uint8Array = randomBytes(32),
  monotonic?: () => number,
): { db: DatabaseSync; store: EntryStore } {
  const db = openDatabase(dataDir.path);
  return { db, store: new EntryStore(db, key, { now, monotonic, timeZone: NY }) };
}

const lockOnInDatabase = (db: DatabaseSync, id: string) =>
  (db.prepare("SELECT lock_on FROM entries WHERE id = ?").get(id) as { lock_on: number }).lock_on;

/** Tuesdays 20:00 to 22:00 in New York. */
const TUESDAY_EVENINGS: Lock = {
  type: "schedule",
  windows: [{ days: [2], start: "20:00", end: "22:00" }],
};
const refused = (status: number) => (err: unknown) =>
  err instanceof LockRefusalError && err.statusCode === status;

test("adds, lists, reveals, edits, renames and deletes an entry", () => {
  let clock = Date.parse("2026-12-01T10:00:00Z");
  const { db, store } = openStore(() => clock);
  try {
    const created = store.create("  Bank  ", "first password");
    assert.equal(created.name, "Bank", "names are trimmed");
    assert.equal(created.createdAt, "2026-12-01T10:00:00.000Z");
    assert.equal(created.updatedAt, created.createdAt);
    assert.equal("text" in created, false);
    assert.deepEqual(created.lock, { type: "none" });
    assert.equal(created.status.unlocked, true);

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

test("enforces a schedule lock on reveal, edit and delete, but not on rename", () => {
  // Tuesday 2026-12-01 at noon in New York, outside the window.
  let clock = Date.parse("2026-12-01T12:00-05:00");
  const { db, store } = openStore(() => clock);
  try {
    const entry = store.create("Bank", "hunter2", TUESDAY_EVENINGS);
    assert.deepEqual(entry.status, {
      on: true,
      unlocked: false,
      canTurnOff: false,
      canTurnOn: false,
      changesAt: "2026-12-02T01:00:00.000Z",
    });

    assert.throws(() => store.reveal(entry.id), refused(423));
    assert.throws(() => store.update(entry.id, { text: "changed" }), refused(423));
    assert.throws(() => store.update(entry.id, { name: "Both", text: "changed" }), refused(423));
    assert.throws(() => store.delete(entry.id), refused(423));
    assert.throws(() => store.turnLockOff(entry.id), refused(423));
    assert.throws(() => store.setLock(entry.id, { type: "none" }), refused(423));
    assert.equal(store.update(entry.id, { name: "Savings" })?.name, "Savings");
    assert.equal(store.count(), 1);

    clock = Date.parse("2026-12-01T20:00-05:00");
    assert.equal(store.reveal(entry.id)?.text, "hunter2");
    store.update(entry.id, { text: "hunter3" });
    assert.equal(store.turnLockOff(entry.id)?.status.on, false);

    // Off, it stays unlocked after the window closes, until turned back on.
    clock = Date.parse("2026-12-03T12:00-05:00");
    assert.equal(store.reveal(entry.id)?.text, "hunter3");
    assert.equal(store.turnLockOn(entry.id)?.status.unlocked, false);
    assert.throws(() => store.reveal(entry.id), refused(423));
    assert.equal(store.list()[0]?.status.on, true);
  } finally {
    db.close();
  }
});

test("an until-date lock can be pushed later while locked, and not earlier", () => {
  let clock = Date.parse("2026-12-01T12:00-05:00");
  const { db, store } = openStore(() => clock);
  try {
    const lock = (iso: string): Lock => ({ type: "until", until: new Date(iso).toISOString() });
    const { id } = store.create("Bank", "hunter2", lock("2026-12-10T09:00-05:00"));

    assert.throws(() => store.setLock(id, lock("2026-12-05T09:00-05:00")), refused(423));
    assert.deepEqual(store.setLock(id, lock("2026-12-20T09:00-05:00"))?.lock, lock("2026-12-20T09:00-05:00"));

    clock = Date.parse("2026-12-19T12:00-05:00");
    assert.throws(() => store.reveal(id), refused(423));
    clock = Date.parse("2026-12-20T09:00-05:00");
    assert.equal(store.reveal(id)?.text, "hunter2");
    assert.equal(store.delete(id), true);
  } finally {
    db.close();
  }
});

test("a lock edited in the database file leaves the entry undecryptable, not unlocked", () => {
  const clock = Date.parse("2026-12-01T12:00-05:00");
  const { db, store } = openStore(() => clock);
  try {
    const until: Lock = { type: "until", until: "2026-12-10T14:00:00.000Z" };
    const edits: [string, Lock, string, number][] = [
      ["lock removed", until, '{"type":"none"}', 0],
      ["date moved earlier", until, '{"type":"until","until":"2026-11-01T14:00:00.000Z"}', 1],
      ["schedule turned off", TUESDAY_EVENINGS, JSON.stringify(TUESDAY_EVENINGS), 0],
      ["random text lock removed", { type: "randomText", words: 8 }, '{"type":"none"}', 0],
    ];
    for (const [label, lock, editedLock, editedOn] of edits) {
      const { id } = store.create(label, "secret", lock);
      db.prepare("UPDATE entries SET lock = ?, lock_on = ? WHERE id = ?").run(editedLock, editedOn, id);

      // The lock now looks open, but the text does not decrypt under it.
      assert.equal(store.list().find((e) => e.id === id)?.status.unlocked, true, label);
      assert.throws(() => store.reveal(id), DecryptionError, label);
      // So does any lock change, which has to decrypt the text to seal it again.
      assert.throws(() => store.setLock(id, TUESDAY_EVENINGS), DecryptionError, label);
    }
  } finally {
    db.close();
  }
});

test("each lock change seals the text again under the new lock", () => {
  let clock = Date.parse("2026-12-01T20:30-05:00");
  const { db, store } = openStore(() => clock);
  const sealedOf = (id: string) =>
    db.prepare("SELECT nonce, ciphertext, tag FROM entries WHERE id = ?").get(id);
  try {
    const { id } = store.create("Bank", "hunter2");
    let before = sealedOf(id);
    for (const change of [
      () => store.setLock(id, TUESDAY_EVENINGS),
      () => store.turnLockOff(id),
      () => store.turnLockOn(id),
      () => store.setLock(id, { type: "none" }),
    ]) {
      change();
      const after = sealedOf(id);
      assert.notDeepEqual(after, before);
      assert.equal(store.reveal(id)?.text, "hunter2");
      before = after;
    }
    // A change that changes nothing writes nothing.
    store.turnLockOff(id);
    assert.deepEqual(sealedOf(id), before);
  } finally {
    db.close();
  }
});

test("entries saved before locks existed still decrypt", () => {
  const key = randomBytes(32);
  const { db, store } = openStore(undefined, key);
  try {
    // A row as the previous version wrote it: no lock columns, and only the
    // id in the associated data.
    const id = "0b9f3c9e-8a43-4b0e-9a57-1f2d3c4b5a69";
    const sealed = encryptText(key, "old secret", Buffer.from(`coldbox/entry/v1/${id}`));
    db.prepare(
      `INSERT INTO entries (id, name, nonce, ciphertext, tag, created_at, updated_at)
       VALUES (?, 'Old', ?, ?, ?, 0, 0)`,
    ).run(id, sealed.nonce, sealed.ciphertext, sealed.tag);

    assert.deepEqual(store.list()[0]?.lock, { type: "none" });
    assert.equal(store.reveal(id)?.text, "old secret");
    store.setLock(id, { type: "until", until: "2099-01-01T00:00:00.000Z" });
    assert.throws(() => store.reveal(id), refused(423));
  } finally {
    db.close();
  }
});

test("a random text lock shows new words for every attempt, and the right words turn it off", () => {
  const key = randomBytes(32);
  const { db, store } = openStore(undefined, key);
  try {
    const { id } = store.create("Bank", "hunter2", { type: "randomText", words: 6 });
    assert.throws(() => store.reveal(id), refused(423));
    // With no words shown, there is nothing to answer.
    assert.throws(() => store.turnLockOff(id, "acid acorn acre acts afar affix"), refused(423));

    const first = store.startChallenge(id);
    assert.equal(first?.length, 6);
    assert.ok(first.every((word) => WORDS.includes(word)));

    // Asking again replaces the words, so the first ones no longer work.
    const second = store.startChallenge(id)!;
    assert.notDeepEqual(second, first);
    assert.throws(() => store.turnLockOff(id, first.join(" ")), refused(423));
    // That wrong attempt used up the second words too.
    assert.throws(() => store.turnLockOff(id, second.join(" ")), refused(423));

    const third = store.startChallenge(id)!;
    assert.equal(store.turnLockOff(id, third.join(" "))?.status.on, false);
    assert.equal(store.reveal(id)?.text, "hunter2");
    assert.throws(() => store.startChallenge(id), refused(409));

    // Off is saved, so it survives a restart.
    const restarted = new EntryStore(db, key, { timeZone: NY });
    assert.equal(restarted.reveal(id)?.text, "hunter2");

    const other = store.create("Other", "x", TUESDAY_EVENINGS);
    assert.throws(() => store.startChallenge(other.id), refused(409));
    assert.equal(store.startChallenge("missing"), undefined);
  } finally {
    db.close();
  }
});

test("a delay lock's wait ends on the monotonic clock, and the end is saved", () => {
  let clock = Date.parse("2026-12-01T12:00-05:00");
  let monotonic = 1_000;
  const key = randomBytes(32);
  const { db, store } = openStore(() => clock, key, () => monotonic);
  try {
    const { id } = store.create("Bank", "hunter2", { type: "delay", minutes: 60 });
    assert.throws(() => store.reveal(id), refused(423));

    const waiting = store.turnLockOff(id);
    assert.deepEqual(waiting?.status, {
      on: true,
      unlocked: false,
      canTurnOff: false,
      canTurnOn: false,
      changesAt: "2026-12-01T18:00:00.000Z",
    });

    // A week ahead on the system clock, 59 minutes on the monotonic clock.
    clock = Date.parse("2026-12-08T12:00-05:00");
    monotonic += 59 * MINUTE;
    assert.throws(() => store.reveal(id), refused(423));
    store.settleWaits();
    assert.equal(store.list()[0]?.status.on, true);

    monotonic += MINUTE;
    assert.equal(store.reveal(id)?.text, "hunter2");
    assert.equal(store.list()[0]?.status.on, false);
    // The database still has the lock on until the wait is settled.
    assert.equal(lockOnInDatabase(db, id), 1);
    store.settleWaits();
    assert.equal(lockOnInDatabase(db, id), 0);

    // Settled, the lock stays off after a restart.
    const restarted = new EntryStore(db, key, { monotonic: () => 0, timeZone: NY });
    assert.equal(restarted.reveal(id)?.text, "hunter2");
  } finally {
    db.close();
  }
});

test("a restart cancels a running wait, and so does turning the lock on", () => {
  let monotonic = 0;
  const key = randomBytes(32);
  const { db, store } = openStore(undefined, key, () => monotonic);
  try {
    const { id } = store.create("Bank", "hunter2", { type: "delay", minutes: 60 });
    assert.equal(typeof store.turnLockOff(id)?.status.changesAt, "string");
    assert.equal(store.turnLockOn(id)?.status.changesAt, undefined);
    monotonic += 60 * MINUTE;
    store.settleWaits();
    assert.throws(() => store.reveal(id), refused(423));

    store.turnLockOff(id);
    const restarted = new EntryStore(db, key, { monotonic: () => monotonic + 60 * MINUTE, timeZone: NY });
    assert.deepEqual(restarted.list()[0]?.status, {
      on: true,
      unlocked: false,
      canTurnOff: true,
      canTurnOn: false,
    });
    restarted.settleWaits();
    assert.throws(() => restarted.reveal(id), refused(423));
  } finally {
    db.close();
  }
});

test("a wait that ends on an entry edited in the database file is reported once", () => {
  let monotonic = 0;
  const { db, store } = openStore(undefined, randomBytes(32), () => monotonic);
  try {
    const { id } = store.create("Bank", "hunter2", { type: "delay", minutes: 1 });
    store.turnLockOff(id);
    db.prepare("UPDATE entries SET lock = ? WHERE id = ?").run('{"type":"delay","minutes":2}', id);
    monotonic += MINUTE;
    assert.throws(() => store.settleWaits(), DecryptionError);
    store.settleWaits();
    assert.equal(lockOnInDatabase(db, id), 1);
  } finally {
    db.close();
  }
});
