import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { Lock, Schedule, TimeRange } from "@coldbox/shared";
import { DecryptionError, encryptText } from "../src/crypto.ts";
import { openDatabase } from "../src/db.ts";
import { DamagedEntryError, EntryStore, LockRefusalError } from "../src/entries.ts";
import { convertScheduleLock } from "../src/legacy.ts";
import { openStorage } from "../src/storage.ts";
import { useTempDataDir } from "./helpers.ts";

const dataDir = useTempDataDir("coldbox-legacy-");
const NY = "America/New_York";

/** Tuesdays 20:00 to 22:00 in New York, and Thursdays 08:00 to 09:00. */
const TUESDAY_EVENING: TimeRange = { days: [2], start: "20:00", end: "22:00" };
const THURSDAY_MORNING: TimeRange = { days: [4], start: "08:00", end: "09:00" };
const refused = (err: unknown) => err instanceof LockRefusalError && err.statusCode === 423;

let nextId = 0;

/**
 * Adds an entry with a schedule lock, as the version before schedules wrote
 * it: the lock under the type "schedule", and the associated data built from
 * the id, the on/off state and the lock alone. The associated data is spelled
 * out here, so the test does not depend on the code that reads it.
 */
function addScheduleLocked(
  db: DatabaseSync,
  key: Uint8Array,
  text: string,
  windows: unknown,
  on = true,
): string {
  const id = `00000000-0000-4000-8000-${String(nextId++).padStart(12, "0")}`;
  const lockJson = JSON.stringify({ type: "schedule", windows });
  const aad = Buffer.from(`coldbox/entry/v1/${id}/lock/${on ? "on" : "off"}/${lockJson}`);
  const sealed = encryptText(key, text, aad);
  db.prepare(
    `INSERT INTO entries (id, name, nonce, ciphertext, tag, created_at, updated_at, lock, lock_on)
     VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?)`,
  ).run(id, `Entry ${id.slice(-2)}`, sealed.nonce, sealed.ciphertext, sealed.tag, lockJson, on ? 1 : 0);
  return id;
}

test("a schedule lock becomes blocks outside its windows and a lock that unlocks in the first", () => {
  assert.deepEqual(convertScheduleLock([TUESDAY_EVENING]), {
    schedule: {
      type: "weekly",
      blocks: [
        { days: [0, 1, 3, 4, 5, 6], start: "00:00", end: "00:00" },
        { days: [2], start: "00:00", end: "20:00" },
        { days: [2], start: "22:00", end: "00:00" },
      ],
    },
    lock: { type: "timeRange", mode: "unlock", days: [2], start: "20:00", end: "22:00" },
  } satisfies { schedule: Schedule; lock: Lock });

  // Windows that left the entry open all week leave nothing blocked.
  const allWeek: TimeRange = { days: [0, 1, 2, 3, 4, 5, 6], start: "06:00", end: "06:00" };
  assert.deepEqual(convertScheduleLock([allWeek]).schedule, { type: "weekly", blocks: [] });
});

test("a converted entry still decrypts, and opens at the same hours", () => {
  let clock = Date.parse("2026-12-01T12:00-05:00");
  const key = randomBytes(32);
  const db = openDatabase(dataDir.path);
  try {
    const id = addScheduleLocked(db, key, "hunter2", [TUESDAY_EVENING]);
    const store = new EntryStore(db, key, { now: () => clock, timeZone: NY });
    assert.equal(store.convertScheduleLocks(), 1);

    // Tuesday noon, outside the window: blocked and locked, as it was.
    const [entry] = store.list();
    assert.deepEqual(entry?.lock, { type: "timeRange", mode: "unlock", ...TUESDAY_EVENING });
    assert.deepEqual(entry?.status, {
      on: true,
      blocked: true,
      locked: true,
      canTurnOff: false,
      canTurnOn: false,
      blockChangesAt: "2026-12-02T01:00:00.000Z",
      lockChangesAt: "2026-12-02T01:00:00.000Z",
    });
    assert.throws(() => store.reveal(id), refused);
    assert.throws(() => store.turnOff(id), refused);
    assert.throws(() => store.delete(id), refused);

    // Inside the window the text is out while the entry stays on.
    clock = Date.parse("2026-12-01T20:00-05:00");
    assert.equal(store.reveal(id)?.text, "hunter2");
    assert.deepEqual(store.list()[0]?.status, {
      on: true,
      blocked: false,
      locked: false,
      canTurnOff: true,
      canTurnOn: false,
      blockChangesAt: "2026-12-02T03:00:00.000Z",
      lockChangesAt: "2026-12-02T03:00:00.000Z",
    });

    // It closes again by itself when the window does.
    clock = Date.parse("2026-12-01T22:00-05:00");
    assert.throws(() => store.reveal(id), refused);
    assert.throws(() => store.setLock(id, { type: "none" }), refused);

    // Turned off inside a window, it stays off, as a schedule lock did.
    clock = Date.parse("2026-12-08T21:00-05:00");
    assert.equal(store.turnOff(id)?.status.on, false);
    clock = Date.parse("2026-12-10T12:00-05:00");
    assert.equal(store.reveal(id)?.text, "hunter2");

    // There is nothing left to convert.
    assert.equal(store.convertScheduleLocks(), 0);
    assert.equal(store.reveal(id)?.text, "hunter2");
  } finally {
    db.close();
  }
});

test("with several windows the text opens in each, and the entry unlocks only in the first", () => {
  let clock = Date.parse("2026-12-03T08:30-05:00");
  const key = randomBytes(32);
  const db = openDatabase(dataDir.path);
  try {
    const id = addScheduleLocked(db, key, "hunter2", [TUESDAY_EVENING, THURSDAY_MORNING]);
    const off = addScheduleLocked(db, key, "was off", [THURSDAY_MORNING, TUESDAY_EVENING], false);
    const store = new EntryStore(db, key, { now: () => clock, timeZone: NY });
    assert.equal(store.convertScheduleLocks(), 2);

    // Thursday morning, in the second window.
    assert.equal(store.reveal(id)?.text, "hunter2");
    assert.throws(() => store.turnOff(id), refused);
    assert.throws(() => store.delete(id), refused);
    clock = Date.parse("2026-12-03T09:00-05:00");
    assert.throws(() => store.reveal(id), refused);
    // Tuesday evening, in the first.
    clock = Date.parse("2026-12-08T20:30-05:00");
    assert.equal(store.reveal(id)?.text, "hunter2");
    assert.equal(store.turnOff(id)?.status.on, false);

    // An entry that was off is still off, with its settings kept for later.
    clock = Date.parse("2026-12-09T12:00-05:00");
    assert.equal(store.reveal(off)?.text, "was off");
    assert.equal(store.turnOn(off)?.status.blocked, true);
    assert.throws(() => store.reveal(off), refused);
  } finally {
    db.close();
  }
});

test("a row edited to look like a schedule lock is left as it was, and stays unreadable", () => {
  const clock = Date.parse("2026-12-01T20:30-05:00");
  const key = randomBytes(32);
  const db = openDatabase(dataDir.path);
  try {
    const store = new EntryStore(db, key, { now: () => clock, timeZone: NY });
    // Windows widened by hand, and an until-date lock replaced by a schedule lock.
    const widened = addScheduleLocked(db, key, "hunter2", [THURSDAY_MORNING]);
    const replaced = store.create("Sealed", "hunter3", { type: "until", until: "2027-01-01T00:00:00.000Z" }).id;
    for (const id of [widened, replaced]) {
      db.prepare("UPDATE entries SET lock = ? WHERE id = ?").run(
        JSON.stringify({ type: "schedule", windows: [TUESDAY_EVENING] }),
        id,
      );
    }
    const rowsOf = () => db.prepare("SELECT * FROM entries ORDER BY id").all();
    const rows = rowsOf();

    assert.equal(store.convertScheduleLocks(), 0);
    assert.deepEqual(rowsOf(), rows);
    // Both read as open on Tuesday evening, and neither decrypts or takes a change.
    for (const id of [widened, replaced]) {
      const listed = store.list().find((e) => e.id === id);
      assert.deepEqual(listed?.lock, { type: "timeRange", mode: "unlock", ...TUESDAY_EVENING });
      assert.equal(listed?.status.blocked, false);
      assert.throws(() => store.reveal(id), DecryptionError);
      assert.throws(() => store.turnOff(id), DecryptionError);
      assert.throws(() => store.setLock(id, { type: "none" }), DecryptionError);
      assert.throws(() => store.setSchedule(id, { type: "weekly", blocks: [] }), DecryptionError);
    }
    assert.deepEqual(rowsOf(), rows);
  } finally {
    db.close();
  }
});

test("started with the wrong key, schedule locks are left alone until the right key is back", () => {
  const clock = Date.parse("2026-12-01T20:30-05:00");
  const key = randomBytes(32);
  const db = openDatabase(dataDir.path);
  try {
    const id = addScheduleLocked(db, key, "hunter2", [TUESDAY_EVENING, THURSDAY_MORNING]);
    const row = () => db.prepare("SELECT * FROM entries WHERE id = ?").get(id);
    const before = row();

    const wrong = new EntryStore(db, randomBytes(32), { now: () => clock, timeZone: NY });
    assert.equal(wrong.convertScheduleLocks(), 0);
    assert.deepEqual(row(), before);
    // The list still loads, and the text is as unreadable as every other entry's.
    assert.equal(wrong.list()[0]?.schedule.type, "weekly");
    assert.throws(() => wrong.reveal(id), DecryptionError);

    const right = new EntryStore(db, key, { now: () => clock, timeZone: NY });
    assert.equal(right.convertScheduleLocks(), 1);
    assert.equal(right.reveal(id)?.text, "hunter2");
  } finally {
    db.close();
  }
});

test("a schedule lock too damaged to read is left alone, and other locks are not touched", () => {
  const key = randomBytes(32);
  const db = openDatabase(dataDir.path);
  try {
    const store = new EntryStore(db, key, { timeZone: NY });
    const kept = store.create("Kept", "hunter2", { type: "randomText", words: 3 });
    const rowOf = (id: string) => db.prepare("SELECT * FROM entries WHERE id = ?").get(id);
    const keptRow = rowOf(kept.id);
    const damaged = [
      addScheduleLocked(db, key, "x", []),
      addScheduleLocked(db, key, "x", [{ days: [9], start: "09:00", end: "10:00" }]),
      addScheduleLocked(db, key, "x", "all day"),
    ];
    const damagedRows = damaged.map(rowOf);

    assert.equal(store.convertScheduleLocks(), 0);
    assert.deepEqual(rowOf(kept.id), keptRow);
    assert.deepEqual(damaged.map(rowOf), damagedRows);
    assert.throws(() => store.reveal(damaged[0]!), DamagedEntryError);
  } finally {
    db.close();
  }
});

test("starting up converts schedule locks, once", async () => {
  const clock = Date.parse("2026-12-01T20:30-05:00");
  const first = await openStorage(dataDir.path, { now: () => clock, timeZone: NY });
  assert.equal(first.convertedScheduleLocks, 0);
  const id = addScheduleLocked(first.db, first.key.key, "hunter2", [TUESDAY_EVENING]);
  first.db.close();

  const second = await openStorage(dataDir.path, { now: () => clock, timeZone: NY });
  try {
    assert.equal(second.convertedScheduleLocks, 1);
    assert.equal(second.entries.reveal(id)?.text, "hunter2");
    assert.equal(second.entries.list()[0]?.schedule.type, "weekly");
  } finally {
    second.db.close();
  }

  const third = await openStorage(dataDir.path, { now: () => clock, timeZone: NY });
  try {
    assert.equal(third.convertedScheduleLocks, 0);
    assert.equal(third.entries.reveal(id)?.text, "hunter2");
  } finally {
    third.db.close();
  }
});
