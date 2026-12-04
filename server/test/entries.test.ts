import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { EntrySummary, Lock, Schedule } from "@coldbox/shared";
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

/** Adds an entry and turns it on, as its owner would to put its lock in force. */
function createOn(store: EntryStore, ...args: Parameters<EntryStore["create"]>): EntrySummary {
  const { id } = store.create(...args);
  const entry = store.turnOn(id);
  assert.ok(entry);
  return entry;
}

const lockOnInDatabase = (db: DatabaseSync, id: string) =>
  (db.prepare("SELECT lock_on FROM entries WHERE id = ?").get(id) as { lock_on: number }).lock_on;

/** Locked except on Tuesdays from 20:00 to 22:00 in New York. */
const TUESDAY_EVENINGS: Lock = {
  type: "timeRange",
  mode: "unlock",
  days: [2],
  start: "20:00",
  end: "22:00",
};
const ALWAYS: Schedule = { type: "always" };
/** Blocked on Tuesdays from 09:00 to 17:00. */
const TUESDAY_DAYTIME: Schedule = {
  type: "weekly",
  blocks: [{ days: [2], start: "09:00", end: "17:00" }],
};
const NO_BLOCKS: Schedule = { type: "weekly", blocks: [] };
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
    assert.deepEqual(created.schedule, { type: "always" });
    assert.deepEqual(created.lock, { type: "none" });
    assert.deepEqual(created.status, {
      on: false,
      blocked: false,
      locked: false,
      canTurnOff: false,
    });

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

test("enforces a time range lock on turning off and loosening, and the block on the text", () => {
  // Tuesday 2026-12-01 at noon in New York, outside the unlocked hours.
  let clock = Date.parse("2026-12-01T12:00-05:00");
  const { db, store } = openStore(() => clock);
  try {
    const entry = createOn(store, "Bank", "hunter2", TUESDAY_EVENINGS);
    assert.deepEqual(entry.schedule, ALWAYS);
    assert.deepEqual(entry.status, {
      on: true,
      blocked: true,
      locked: true,
      canTurnOff: false,
      lockChangesAt: "2026-12-02T01:00:00.000Z",
    });

    assert.throws(() => store.reveal(entry.id), refused(423));
    assert.throws(() => store.update(entry.id, { text: "changed" }), refused(423));
    assert.throws(() => store.update(entry.id, { name: "Both", text: "changed" }), refused(423));
    assert.throws(() => store.turnOff(entry.id), refused(423));
    assert.throws(() => store.setLock(entry.id, { type: "none" }), refused(423));
    assert.throws(() => store.setSchedule(entry.id, TUESDAY_DAYTIME), refused(423));
    assert.equal(store.update(entry.id, { name: "Savings" })?.name, "Savings");
    assert.equal(store.count(), 1);

    // In its unlocked hours the entry is still blocked, until it is turned off.
    clock = Date.parse("2026-12-01T20:00-05:00");
    assert.throws(() => store.reveal(entry.id), refused(423));
    assert.equal(store.turnOff(entry.id)?.status.on, false);
    assert.equal(store.reveal(entry.id)?.text, "hunter2");
    store.update(entry.id, { text: "hunter3" });

    // Off, it stays that way after those hours end, until turned back on.
    clock = Date.parse("2026-12-03T12:00-05:00");
    assert.equal(store.reveal(entry.id)?.text, "hunter3");
    const on = store.turnOn(entry.id);
    assert.deepEqual([on?.status.blocked, on?.status.locked], [true, true]);
    assert.throws(() => store.reveal(entry.id), refused(423));
    assert.equal(store.list()[0]?.status.on, true);
  } finally {
    db.close();
  }
});

test("a weekly schedule lets the text out between its blocks, while the lock keeps the settings", () => {
  let clock = Date.parse("2026-12-01T12:00-05:00");
  const { db, store } = openStore(() => clock);
  try {
    const entry = createOn(store, "Bank", "hunter2", { type: "randomText", words: 4 }, TUESDAY_DAYTIME);
    assert.deepEqual(entry.schedule, TUESDAY_DAYTIME);
    assert.deepEqual(entry.status, {
      on: true,
      blocked: true,
      locked: true,
      canTurnOff: true,
      blockChangesAt: "2026-12-01T22:00:00.000Z",
    });
    assert.throws(() => store.reveal(entry.id), refused(423));

    // After the block the text is out, but the entry is as locked as before.
    clock = Date.parse("2026-12-01T17:00-05:00");
    assert.equal(store.reveal(entry.id)?.text, "hunter2");
    store.update(entry.id, { text: "hunter3" });
    assert.throws(() => store.setSchedule(entry.id, NO_BLOCKS), refused(423));
    assert.throws(() => store.setLock(entry.id, { type: "none" }), refused(423));

    // Blocked time can be added, and takes effect at once.
    const evenings: Schedule = {
      type: "weekly",
      blocks: [...TUESDAY_DAYTIME.blocks, { days: [2], start: "17:00", end: "19:00" }],
    };
    assert.equal(store.setSchedule(entry.id, evenings)?.status.blocked, true);
    assert.throws(() => store.reveal(entry.id), refused(423));
    assert.equal(store.setSchedule(entry.id, ALWAYS)?.status.blockChangesAt, undefined);

    // The lock's own way out still works, and then the schedule can be loosened.
    const words = store.startChallenge(entry.id)!;
    assert.equal(store.turnOff(entry.id, words.join(" "))?.status.on, false);
    assert.deepEqual(store.setSchedule(entry.id, NO_BLOCKS)?.schedule, NO_BLOCKS);
    assert.equal(store.reveal(entry.id)?.text, "hunter3");
  } finally {
    db.close();
  }
});

test("an entry with no lock is blocked while it is on, and turned off at any time", () => {
  let clock = Date.parse("2026-12-01T12:00-05:00");
  const { db, store } = openStore(() => clock);
  try {
    // A schedule alone does not turn a new entry on.
    const { id, status } = store.create("Bank", "hunter2", undefined, TUESDAY_DAYTIME);
    assert.equal(status.on, false);
    assert.equal(store.reveal(id)?.text, "hunter2");

    assert.deepEqual(store.turnOn(id)?.status, {
      on: true,
      blocked: true,
      locked: false,
      canTurnOff: true,
      blockChangesAt: "2026-12-01T22:00:00.000Z",
    });
    assert.throws(() => store.reveal(id), refused(423));
    clock = Date.parse("2026-12-01T18:00-05:00");
    assert.equal(store.reveal(id)?.text, "hunter2");

    // Never locked, it can be loosened, turned off or deleted inside a block too.
    clock = Date.parse("2026-12-08T12:00-05:00");
    assert.throws(() => store.reveal(id), refused(423));
    assert.deepEqual(store.setSchedule(id, NO_BLOCKS)?.status.blocked, false);
    store.setSchedule(id, ALWAYS);
    assert.equal(store.turnOff(id)?.status.on, false);
    assert.equal(store.reveal(id)?.text, "hunter2");
    store.turnOn(id);
    assert.equal(store.delete(id), true);
  } finally {
    db.close();
  }
});

test("an until-date lock can be pushed later while locked, and not earlier", () => {
  let clock = Date.parse("2026-12-01T12:00-05:00");
  const { db, store } = openStore(() => clock);
  try {
    const lock = (iso: string): Lock => ({ type: "until", until: new Date(iso).toISOString() });
    const { id } = createOn(store, "Bank", "hunter2", lock("2026-12-10T09:00-05:00"));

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

test("an until-date lock is no lock once its date has passed, and is saved that way at the next change", () => {
  let clock = Date.parse("2026-12-01T12:00-05:00");
  const { db, store } = openStore(() => clock);
  try {
    const until = '{"type":"until","until":"2026-12-10T14:00:00.000Z"}';
    const { id } = createOn(store, "Bank", "hunter2", JSON.parse(until) as Lock);
    const saved = () => ({ ...db.prepare("SELECT lock, lock_on FROM entries WHERE id = ?").get(id) });

    clock = Date.parse("2026-12-10T14:00:00.000Z");
    const [listed] = store.list();
    assert.deepEqual(listed?.lock, { type: "none" });
    assert.deepEqual(listed?.status, { on: false, blocked: false, locked: false, canTurnOff: false });
    assert.equal(store.reveal(id)?.text, "hunter2");
    // Reading and editing the text leave the row's lock as it was saved.
    assert.deepEqual(store.update(id, { text: "hunter3" })?.lock, { type: "none" });
    assert.deepEqual(saved(), { lock: until, lock_on: 1 });

    // Turned back on, the entry is saved with no lock, and its text still decrypts.
    const backOn = store.turnOn(id);
    assert.deepEqual(backOn?.lock, { type: "none" });
    assert.deepEqual(backOn?.status, { on: true, blocked: true, locked: false, canTurnOff: true });
    assert.deepEqual(saved(), { lock: '{"type":"none"}', lock_on: 1 });
    assert.equal(store.turnOff(id)?.status.on, false);
    assert.equal(store.reveal(id)?.text, "hunter3");
  } finally {
    db.close();
  }
});

test("a schedule or lock edited in the database file leaves the entry undecryptable, not readable", () => {
  const clock = Date.parse("2026-12-01T12:00-05:00");
  const { db, store } = openStore(() => clock);
  try {
    const until: Lock = { type: "until", until: "2026-12-10T14:00:00.000Z" };
    const random: Lock = { type: "randomText", words: 8 };
    const none = '{"type":"none"}';
    /** The entry's settings, the columns edited by hand, and a lock change the engine allows after. */
    const edits: [string, Lock, Schedule, Record<string, string | number>, Lock][] = [
      ["lock removed", until, ALWAYS, { lock: none, lock_on: 0 }, TUESDAY_EVENINGS],
      [
        "date moved earlier",
        until,
        ALWAYS,
        { lock: '{"type":"until","until":"2026-11-01T14:00:00.000Z"}' },
        TUESDAY_EVENINGS,
      ],
      ["entry turned off", TUESDAY_EVENINGS, ALWAYS, { lock_on: 0 }, random],
      ["random text lock removed", random, ALWAYS, { lock: none, lock_on: 0 }, TUESDAY_EVENINGS],
      // The lock is left alone, and only the schedule is loosened.
      ["blocks added in place of all times", random, ALWAYS, { schedule: JSON.stringify(NO_BLOCKS) }, { type: "randomText", words: 9 }],
      ["blocks removed", random, TUESDAY_DAYTIME, { schedule: JSON.stringify(NO_BLOCKS) }, { type: "randomText", words: 9 }],
      [
        "schedule and lock removed",
        random,
        TUESDAY_DAYTIME,
        { schedule: JSON.stringify(NO_BLOCKS), lock: none, lock_on: 0 },
        TUESDAY_EVENINGS,
      ],
    ];
    for (const [label, lock, schedule, columns, change] of edits) {
      const { id, status } = createOn(store, label, "secret", lock, schedule);
      assert.equal(status.blocked, true, label);
      const names = Object.keys(columns);
      db.prepare(`UPDATE entries SET ${names.map((name) => `${name} = ?`).join(", ")} WHERE id = ?`).run(
        ...Object.values(columns),
        id,
      );

      // The entry now looks open, but the text does not decrypt under its settings.
      assert.equal(store.list().find((e) => e.id === id)?.status.blocked, false, label);
      assert.throws(() => store.reveal(id), DecryptionError, label);
      // So does any lock change, which has to decrypt the text to seal it again.
      assert.throws(() => store.setLock(id, change), DecryptionError, label);
    }
  } finally {
    db.close();
  }
});

test("each change to the schedule, the lock or on and off seals the text again", () => {
  // Tuesday evening: in the lock's unlocked hours, and outside the schedule's block.
  let clock = Date.parse("2026-12-01T20:30-05:00");
  const { db, store } = openStore(() => clock);
  const sealedOf = (id: string) =>
    db.prepare("SELECT nonce, ciphertext, tag FROM entries WHERE id = ?").get(id);
  try {
    const { id } = store.create("Bank", "hunter2");
    let before = sealedOf(id);
    for (const change of [
      () => store.setSchedule(id, TUESDAY_DAYTIME),
      () => store.setLock(id, TUESDAY_EVENINGS),
      () => store.turnOn(id),
      () => store.turnOff(id),
      () => store.setLock(id, { type: "none" }),
      () => store.setSchedule(id, NO_BLOCKS),
    ]) {
      change();
      const after = sealedOf(id);
      assert.notDeepEqual(after, before);
      assert.equal(store.reveal(id)?.text, "hunter2");
      before = after;
    }
    // A change that changes nothing writes nothing.
    store.setSchedule(id, NO_BLOCKS);
    store.turnOff(id);
    assert.deepEqual(sealedOf(id), before);
  } finally {
    db.close();
  }
});

test("entries saved before locks existed still decrypt", () => {
  const key = randomBytes(32);
  const { db, store } = openStore(undefined, key);
  try {
    // A row as the first version wrote it: no lock or schedule columns, and
    // only the id in the associated data.
    const id = "0b9f3c9e-8a43-4b0e-9a57-1f2d3c4b5a69";
    const sealed = encryptText(key, "old secret", Buffer.from(`coldbox/entry/v1/${id}`));
    db.prepare(
      `INSERT INTO entries (id, name, nonce, ciphertext, tag, created_at, updated_at)
       VALUES (?, 'Old', ?, ?, ?, 0, 0)`,
    ).run(id, sealed.nonce, sealed.ciphertext, sealed.tag);

    assert.deepEqual(store.list()[0]?.lock, { type: "none" });
    assert.deepEqual(store.list()[0]?.schedule, ALWAYS);
    assert.equal(store.reveal(id)?.text, "old secret");
    store.setLock(id, { type: "until", until: "2099-01-01T00:00:00.000Z" });
    store.turnOn(id);
    assert.throws(() => store.reveal(id), refused(423));
  } finally {
    db.close();
  }
});

test("a random text lock shows new words for every attempt, and the right words turn the entry off", () => {
  const key = randomBytes(32);
  const { db, store } = openStore(undefined, key);
  try {
    const { id } = createOn(store, "Bank", "hunter2", { type: "randomText", words: 6 });
    assert.throws(() => store.reveal(id), refused(423));
    // With no words shown, there is nothing to answer.
    assert.throws(() => store.turnOff(id, "acid acorn acre acts afar affix"), refused(423));

    const first = store.startChallenge(id);
    assert.equal(first?.length, 6);
    assert.ok(first.every((word) => WORDS.includes(word)));

    // Asking again replaces the words, so the first ones no longer work.
    const second = store.startChallenge(id)!;
    assert.notDeepEqual(second, first);
    assert.throws(() => store.turnOff(id, first.join(" ")), refused(423));
    // That wrong attempt used up the second words too.
    assert.throws(() => store.turnOff(id, second.join(" ")), refused(423));

    const third = store.startChallenge(id)!;
    assert.equal(store.turnOff(id, third.join(" "))?.status.on, false);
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
    const { id } = createOn(store, "Bank", "hunter2", { type: "delay", minutes: 60 });
    assert.throws(() => store.reveal(id), refused(423));

    const waiting = store.turnOff(id);
    assert.deepEqual(waiting?.status, {
      on: true,
      blocked: true,
      locked: true,
      canTurnOff: false,
      blockChangesAt: "2026-12-01T18:00:00.000Z",
      lockChangesAt: "2026-12-01T18:00:00.000Z",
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
    // The database still has the entry on until the wait is settled.
    assert.equal(lockOnInDatabase(db, id), 1);
    store.settleWaits();
    assert.equal(lockOnInDatabase(db, id), 0);

    // Settled, the entry stays off after a restart.
    const restarted = new EntryStore(db, key, { monotonic: () => 0, timeZone: NY });
    assert.equal(restarted.reveal(id)?.text, "hunter2");
  } finally {
    db.close();
  }
});

test("a restart cancels a running wait, and so does turning the entry on", () => {
  let monotonic = 0;
  const key = randomBytes(32);
  const { db, store } = openStore(undefined, key, () => monotonic);
  try {
    const { id } = createOn(store, "Bank", "hunter2", { type: "delay", minutes: 60 });
    assert.equal(typeof store.turnOff(id)?.status.lockChangesAt, "string");
    assert.equal(store.turnOn(id)?.status.lockChangesAt, undefined);
    monotonic += 60 * MINUTE;
    store.settleWaits();
    assert.throws(() => store.reveal(id), refused(423));

    store.turnOff(id);
    const restarted = new EntryStore(db, key, { monotonic: () => monotonic + 60 * MINUTE, timeZone: NY });
    assert.deepEqual(restarted.list()[0]?.status, {
      on: true,
      blocked: true,
      locked: true,
      canTurnOff: true,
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
    const { id } = createOn(store, "Bank", "hunter2", { type: "delay", minutes: 1 });
    store.turnOff(id);
    db.prepare("UPDATE entries SET lock = ? WHERE id = ?").run('{"type":"delay","minutes":2}', id);
    monotonic += MINUTE;
    assert.throws(() => store.settleWaits(), DecryptionError);
    store.settleWaits();
    assert.equal(lockOnInDatabase(db, id), 1);
  } finally {
    db.close();
  }
});

test("a blocked and locked entry can be deleted, even with a challenge showing", () => {
  const { db, store } = openStore();
  try {
    const { id, status } = createOn(store, "Bank", "hunter2", { type: "randomText", words: 4 });
    assert.deepEqual([status.blocked, status.locked], [true, true]);
    assert.ok(store.startChallenge(id));
    assert.equal(store.delete(id), true);
    assert.deepEqual(store.list(), []);
    assert.equal(store.startChallenge(id), undefined);
  } finally {
    db.close();
  }
});
