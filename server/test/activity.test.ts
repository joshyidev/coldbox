import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { ActivityEvent, Lock, Schedule } from "@coldbox/shared";
import { ActivityLog } from "../src/activity.ts";
import { openDatabase } from "../src/db.ts";
import { EntryStore, LockRefusalError } from "../src/entries.ts";
import { useTempDataDir } from "./helpers.ts";

const dataDir = useTempDataDir("coldbox-activity-");
const NY = "America/New_York";
const MINUTE = 60_000;

/** Locked except on Tuesdays from 20:00 to 22:00 in New York. */
const TUESDAY_EVENINGS: Lock = {
  type: "timeRange",
  mode: "unlock",
  days: [2],
  start: "20:00",
  end: "22:00",
};
/** Blocked on Tuesdays from 09:00 to 17:00. */
const TUESDAY_DAYTIME: Schedule = {
  type: "weekly",
  blocks: [{ days: [2], start: "09:00", end: "17:00" }],
};
const NONE: Lock = { type: "none" };

/** A store on fake clocks that start on Tuesday 2026-12-01 at noon in New York. */
function open(makeLog = (db: DatabaseSync) => new ActivityLog(db)) {
  const db = openDatabase(dataDir.path);
  const clocks = { now: Date.parse("2026-12-01T12:00-05:00"), monotonic: 0 };
  const log = makeLog(db);
  const store = new EntryStore(db, randomBytes(32), {
    now: () => clocks.now,
    monotonic: () => clocks.monotonic,
    timeZone: NY,
    activity: log,
  });
  return { db, store, log, clocks };
}

/** The log's lines, oldest first, each as the entry's name and the event. */
function linesOf(log: ActivityLog): [string | undefined, ActivityEvent][] {
  return log
    .list({ limit: 500 })
    .lines.reverse()
    .map((line) => [line.entry?.name, line.event]);
}

const refused = (err: unknown) => err instanceof LockRefusalError && err.statusCode === 423;

test("adding, revealing, editing, renaming and deleting an entry each write a line", () => {
  const { db, store, log, clocks } = open();
  try {
    const { id } = store.create("Bank", "hunter2");
    clocks.now += MINUTE;
    store.reveal(id);
    store.update(id, { text: "hunter3" });
    store.update(id, { name: " Savings " });
    // The same name again is no rename.
    store.update(id, { name: "Savings" });
    store.update(id, { name: "Joint", text: "hunter4" });
    store.delete(id);

    assert.deepEqual(linesOf(log), [
      ["Bank", { type: "added" }],
      ["Bank", { type: "revealed" }],
      ["Bank", { type: "textEdited" }],
      ["Savings", { type: "renamed", from: "Bank" }],
      ["Joint", { type: "renamed", from: "Savings" }],
      ["Joint", { type: "textEdited" }],
      ["Joint", { type: "deleted" }],
    ]);

    const { lines } = log.list();
    assert.equal(lines.at(-1)?.at, "2026-12-01T17:00:00.000Z");
    assert.equal(lines[0]?.at, "2026-12-01T17:01:00.000Z");
    assert.ok(lines.every((line) => line.entry?.id === id));
    // Listing the entries is not something that happened to one.
    store.list();
    assert.equal(log.list().lines.length, lines.length);
  } finally {
    db.close();
  }
});

test("lock and schedule changes and turning on and off each write a line", () => {
  const { db, store, log } = open();
  try {
    // Added with a lock and a schedule, which read as changes from a new entry's own.
    const { id } = store.create("Bank", "hunter2", TUESDAY_EVENINGS, TUESDAY_DAYTIME);
    store.setSchedule(id, { type: "weekly", blocks: [] });
    store.setLock(id, NONE);
    store.turnOn(id);
    store.turnOff(id);
    // Changes that change nothing write nothing.
    store.setLock(id, NONE);
    store.setSchedule(id, { type: "weekly", blocks: [] });
    store.turnOff(id);
    store.turnOn(id);
    store.turnOn(id);

    assert.deepEqual(linesOf(log), [
      ["Bank", { type: "added" }],
      [
        "Bank",
        {
          type: "scheduleChanged",
          from: { type: "always" },
          to: { type: "weekly", minutes: 8 * 60 },
        },
      ],
      ["Bank", { type: "lockChanged", from: NONE, to: TUESDAY_EVENINGS }],
      [
        "Bank",
        {
          type: "scheduleChanged",
          from: { type: "weekly", minutes: 8 * 60 },
          to: { type: "weekly", minutes: 0 },
        },
      ],
      ["Bank", { type: "lockChanged", from: TUESDAY_EVENINGS, to: NONE }],
      ["Bank", { type: "turnedOn" }],
      ["Bank", { type: "turnedOff", by: "owner" }],
      ["Bank", { type: "turnedOn" }],
    ]);
  } finally {
    db.close();
  }
});

test("a request refused because the entry is blocked or locked writes a line", () => {
  const { db, store, log } = open();
  try {
    // Tuesday noon: inside the block, and outside the lock's unlocked hours.
    const { id } = store.create("Bank", "hunter2", TUESDAY_EVENINGS, TUESDAY_DAYTIME);
    store.turnOn(id);
    const before = linesOf(log).length;

    assert.throws(() => store.reveal(id), refused);
    assert.throws(() => store.update(id, { text: "hunter3" }), refused);
    // A rename sent with a refused text edit is not made.
    assert.throws(() => store.update(id, { name: "Savings", text: "hunter3" }), refused);
    assert.throws(() => store.turnOff(id), refused);
    assert.throws(() => store.setLock(id, NONE), refused);
    assert.throws(() => store.setSchedule(id, { type: "weekly", blocks: [] }), refused);

    assert.deepEqual(linesOf(log).slice(before), [
      ["Bank", { type: "refused", action: "reveal" }],
      ["Bank", { type: "refused", action: "editText" }],
      ["Bank", { type: "refused", action: "editText" }],
      ["Bank", { type: "refused", action: "turnOff" }],
      ["Bank", { type: "refused", action: "setLock" }],
      ["Bank", { type: "refused", action: "setSchedule" }],
    ]);
  } finally {
    db.close();
  }
});

test("a request that is refused for another reason writes no line", () => {
  const { db, store, log } = open();
  try {
    const { id } = store.create("Bank", "hunter2");
    store.turnOn(id);
    const before = linesOf(log).length;
    const status = (code: number) => (err: unknown) =>
      err instanceof LockRefusalError && err.statusCode === code;

    // A date in the past, a lock for an entry with none that is on, and words
    // for a lock that has none to type.
    assert.throws(() => store.setLock(id, { type: "until", until: "2026-01-01T00:00:00.000Z" }), status(400));
    assert.throws(() => store.setLock(id, { type: "randomText", words: 3 }), status(409));
    assert.throws(() => store.startChallenge(id), status(409));
    assert.equal(store.reveal("missing"), undefined);

    assert.equal(linesOf(log).length, before);
  } finally {
    db.close();
  }
});

test("a random text lock logs each failed challenge and the turn-off, but not the words", () => {
  const { db, store, log } = open();
  try {
    const { id } = store.create("Bank", "hunter2", { type: "randomText", words: 4 });
    store.turnOn(id);
    const before = linesOf(log).length;

    // No words were asked for, so this is no answer to a challenge.
    assert.throws(() => store.turnOff(id, "typed-marker one two three"), refused);
    store.startChallenge(id);
    assert.throws(() => store.turnOff(id, "typed-marker one two three"), refused);
    const words = store.startChallenge(id)!;
    assert.equal(store.turnOff(id, words.join(" "))?.status.on, false);

    assert.deepEqual(linesOf(log).slice(before), [
      ["Bank", { type: "refused", action: "turnOff" }],
      ["Bank", { type: "challengeFailed" }],
      ["Bank", { type: "turnedOff", by: "words" }],
    ]);
    const stored = JSON.stringify(db.prepare("SELECT * FROM activity").all());
    assert.equal(stored.includes("typed-marker"), false);
    assert.ok(words.every((word) => !stored.includes(`"${word}"`)));
  } finally {
    db.close();
  }
});

test("a delay lock logs its wait starting, being cancelled and ending", () => {
  const { db, store, log, clocks } = open();
  try {
    const { id } = store.create("Bank", "hunter2", { type: "delay", minutes: 60 });
    store.turnOn(id);
    const before = linesOf(log).length;

    store.turnOff(id);
    // Asking again while the wait runs changes nothing.
    store.turnOff(id);
    store.turnOn(id);
    store.turnOff(id);
    // A longer wait is a tighter lock, and setting it drops the running wait.
    store.setLock(id, { type: "delay", minutes: 90 });
    store.turnOff(id);

    clocks.monotonic += 89 * MINUTE;
    store.settle();
    assert.equal(linesOf(log).at(-1)?.[1].type, "waitStarted");
    clocks.monotonic += MINUTE;
    clocks.now += 90 * MINUTE;
    store.settle();
    store.settle();

    assert.deepEqual(linesOf(log).slice(before), [
      ["Bank", { type: "waitStarted", minutes: 60 }],
      ["Bank", { type: "waitCancelled" }],
      ["Bank", { type: "waitStarted", minutes: 60 }],
      [
        "Bank",
        {
          type: "lockChanged",
          from: { type: "delay", minutes: 60 },
          to: { type: "delay", minutes: 90 },
        },
      ],
      ["Bank", { type: "waitCancelled" }],
      ["Bank", { type: "waitStarted", minutes: 90 }],
      ["Bank", { type: "turnedOff", by: "wait" }],
    ]);
    assert.equal(log.list().lines[0]?.at, "2026-12-01T18:30:00.000Z");
  } finally {
    db.close();
  }
});

test("a wait that has ended is logged before what the owner does next", () => {
  const { db, store, log, clocks } = open();
  try {
    const { id } = store.create("Bank", "hunter2", { type: "delay", minutes: 5 });
    store.turnOn(id);
    store.turnOff(id);
    const before = linesOf(log).length;

    // The wait ends, and the text is revealed before the server's next settle.
    clocks.monotonic += 5 * MINUTE;
    assert.equal(store.reveal(id)?.text, "hunter2");
    store.settle();

    assert.deepEqual(linesOf(log).slice(before), [
      ["Bank", { type: "turnedOff", by: "wait" }],
      ["Bank", { type: "revealed" }],
    ]);
  } finally {
    db.close();
  }
});

test("an until-date lock's date passing is saved and logged once, on or off", () => {
  const { db, store, log, clocks } = open();
  try {
    const until: Lock = { type: "until", until: "2026-12-10T14:00:00.000Z" };
    const on = store.create("On", "hunter2", until);
    store.turnOn(on.id);
    const off = store.create("Off", "hunter3", until);
    const later = store.create("Later", "hunter4", { type: "until", until: "2026-12-11T14:00:00.000Z" });
    store.turnOn(later.id);
    const before = linesOf(log).length;
    const saved = (id: string) => ({
      ...db.prepare("SELECT lock, lock_on FROM entries WHERE id = ?").get(id),
    });

    clocks.now = Date.parse(until.until) - 1;
    store.settle();
    assert.equal(linesOf(log).length, before);

    clocks.now += 1;
    store.settle();
    store.settle();
    assert.deepEqual(
      linesOf(log)
        .slice(before)
        .sort(([a], [b]) => (a ?? "").localeCompare(b ?? "")),
      [
        ["Off", { type: "lockEnded" }],
        ["On", { type: "turnedOff", by: "date" }],
      ],
    );
    assert.deepEqual(saved(on.id), { lock: '{"type":"none"}', lock_on: 0 });
    assert.deepEqual(saved(off.id), { lock: '{"type":"none"}', lock_on: 0 });
    assert.equal(saved(later.id).lock_on, 1);
    assert.equal(store.reveal(on.id)?.text, "hunter2");
    assert.equal(store.reveal(off.id)?.text, "hunter3");
  } finally {
    db.close();
  }
});

test("an entry edited in the database file whose date passes is reported once", () => {
  const { db, store, log, clocks } = open();
  try {
    const { id } = store.create("Bank", "hunter2", { type: "until", until: "2026-12-10T14:00:00.000Z" });
    store.turnOn(id);
    const other = store.create("Other", "hunter3", { type: "until", until: "2026-12-10T14:00:00.000Z" });
    store.turnOn(other.id);
    db.prepare("UPDATE entries SET lock = ? WHERE id = ?").run(
      '{"type":"until","until":"2026-12-02T14:00:00.000Z"}',
      id,
    );
    const before = linesOf(log).length;

    // The edited date has passed, but the text does not decrypt under it.
    clocks.now = Date.parse("2026-12-03T12:00-05:00");
    assert.throws(() => store.settle(), /could not be decrypted/);
    store.settle();
    assert.equal(linesOf(log).length, before);

    // The entry that was left alone still turns off on its own date.
    clocks.now = Date.parse("2026-12-10T14:00:00.000Z");
    store.settle();
    assert.deepEqual(linesOf(log).slice(before), [["Other", { type: "turnedOff", by: "date" }]]);
  } finally {
    db.close();
  }
});

test("no line contains entry text", async () => {
  const texts = ["text-marker-first", "text-marker-edited", "text-marker-with-lock"];
  const { db, store, log, clocks } = open();
  const { id } = store.create("Bank", texts[0]!);
  store.reveal(id);
  store.update(id, { text: texts[1]! });
  store.update(id, { name: "Savings" });
  store.setSchedule(id, TUESDAY_DAYTIME);
  store.turnOn(id);
  assert.throws(() => store.reveal(id), refused);
  assert.throws(() => store.update(id, { text: "text-marker-refused" }), refused);
  store.turnOff(id);
  const locked = store.create("Card", texts[2]!, { type: "delay", minutes: 1 });
  store.turnOn(locked.id);
  store.turnOff(locked.id);
  clocks.monotonic += MINUTE;
  store.settle();
  store.reveal(locked.id);
  store.delete(locked.id);

  const { lines } = log.list({ limit: 500 });
  assert.ok(lines.length >= 15);
  const stored = JSON.stringify([lines, db.prepare("SELECT * FROM activity").all()]);
  for (const marker of [...texts, "text-marker"]) assert.equal(stored.includes(marker), false);
  db.close();

  // Names are in the log in the clear, so finding one shows the scan sees it.
  let sawName = false;
  for (const file of await readdir(dataDir.path)) {
    const bytes = await readFile(path.join(dataDir.path, file));
    if (bytes.includes("Savings")) sawName = true;
    assert.equal(bytes.includes("text-marker"), false, `${file} contains entry text`);
  }
  assert.equal(sawName, true);
});

test("a change is not saved without its line, and no text is revealed without one", () => {
  /** A log that can be made to fail, as a full disk would make it. */
  let failing = false;
  class FailingLog extends ActivityLog {
    override record(...args: Parameters<ActivityLog["record"]>): void {
      if (failing) throw new Error("the log is not writable");
      super.record(...args);
    }
  }
  const { db, store, log } = open((db) => new FailingLog(db));
  try {
    const { id } = store.create("Bank", "hunter2");
    const before = linesOf(log);
    failing = true;

    assert.throws(() => store.create("Card", "hunter3"), /not writable/);
    assert.throws(() => store.reveal(id), /not writable/);
    assert.throws(() => store.update(id, { name: "Savings", text: "hunter4" }), /not writable/);
    assert.throws(() => store.setLock(id, TUESDAY_EVENINGS), /not writable/);
    assert.throws(() => store.setSchedule(id, TUESDAY_DAYTIME), /not writable/);
    assert.throws(() => store.turnOn(id), /not writable/);
    assert.throws(() => store.delete(id), /not writable/);

    failing = false;
    const entries = store.list();
    assert.equal(entries.length, 1);
    assert.deepEqual(
      [entries[0]?.name, entries[0]?.lock, entries[0]?.schedule, entries[0]?.status.on],
      ["Bank", NONE, { type: "always" }, false],
    );
    assert.deepEqual(linesOf(log), before);
    assert.equal(store.reveal(id)?.text, "hunter2");
  } finally {
    db.close();
  }
});

test("no statement of its own changes or removes the log's lines", () => {
  const { db, store, log } = open();
  try {
    const { id } = store.create("Bank", "hunter2");
    store.reveal(id);
    assert.throws(() => db.exec("UPDATE activity SET entry_name = 'Other'"), /append-only/);
    assert.throws(() => db.exec("DELETE FROM activity"), /append-only/);
    assert.throws(() => db.exec("DELETE FROM activity WHERE id = 2"), /append-only/);
    assert.deepEqual(linesOf(log), [
      ["Bank", { type: "added" }],
      ["Bank", { type: "revealed" }],
    ]);
    assert.deepEqual(
      log.list().lines.map((line) => line.id),
      [2, 1],
    );
  } finally {
    db.close();
  }
});

test("clearing the log removes every line, and its ids are never used again", () => {
  const { db, store, log } = open();
  try {
    const { id } = store.create("Bank", "hunter2");
    store.reveal(id);
    log.clear();
    assert.deepEqual(log.list(), { lines: [], more: false });
    assert.deepEqual(db.prepare("SELECT * FROM activity").all(), []);

    // The entry is as it was, and what happens next is logged as before,
    // without a line for the clear.
    assert.equal(store.reveal(id)?.text, "hunter2");
    assert.deepEqual(
      log.list().lines.map((line) => [line.id, line.entry?.name, line.event]),
      [[3, "Bank", { type: "revealed" }]],
    );
    // A statement still cannot change or remove a line.
    assert.throws(() => db.exec("UPDATE activity SET entry_name = 'Other'"), /append-only/);
    assert.throws(() => db.exec("DELETE FROM activity"), /append-only/);
    assert.equal(log.list().lines.length, 1);

    // An empty log is cleared too, and is append-only afterwards as well.
    log.clear();
    log.clear();
    assert.deepEqual(log.list(), { lines: [], more: false });
    store.reveal(id);
    assert.throws(() => db.exec("DELETE FROM activity"), /append-only/);
    assert.deepEqual(
      log.list().lines.map((line) => line.id),
      [4],
    );
  } finally {
    db.close();
  }
});

test("a clear that fails leaves every line, and the log still append-only", () => {
  const { db, store, log } = open();
  try {
    store.create("Bank", "hunter2");
    // Something else that stops the lines being removed, once the log's own
    // trigger is out of the way.
    db.exec(`CREATE TRIGGER in_the_way BEFORE DELETE ON activity
      BEGIN SELECT RAISE(ABORT, 'Not now.'); END`);
    assert.throws(() => log.clear(), /Not now/);
    assert.equal(db.isTransaction, false);
    db.exec("DROP TRIGGER in_the_way");

    assert.deepEqual(linesOf(log), [["Bank", { type: "added" }]]);
    assert.throws(() => db.exec("DELETE FROM activity"), /append-only/);
    log.clear();
    assert.deepEqual(linesOf(log), []);
  } finally {
    db.close();
  }
});

test("the log is read a page at a time, newest first", () => {
  const { db, log } = open();
  try {
    assert.deepEqual(log.list(), { lines: [], more: false });
    for (let i = 1; i <= 5; i++) log.record(i * 1000, { type: "revealed" }, { id: "e", name: `n${i}` });
    // A line about no single entry.
    log.record(6000, { type: "added" });

    const first = log.list({ limit: 4 });
    assert.deepEqual(
      first.lines.map((line) => line.id),
      [6, 5, 4, 3],
    );
    assert.equal(first.more, true);
    assert.equal("entry" in first.lines[0]!, false);
    assert.deepEqual(first.lines[1], {
      id: 5,
      at: "1970-01-01T00:00:05.000Z",
      entry: { id: "e", name: "n5" },
      event: { type: "revealed" },
    });

    const rest = log.list({ before: 3, limit: 4 });
    assert.deepEqual(
      rest.lines.map((line) => line.id),
      [2, 1],
    );
    assert.equal(rest.more, false);
    assert.equal(log.list({ limit: 6 }).more, false);
    assert.equal(log.list().lines.length, 6);
  } finally {
    db.close();
  }
});
