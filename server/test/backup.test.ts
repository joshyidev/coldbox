import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { ActivityEvent, EntrySummary, Lock, Schedule } from "@coldbox/shared";
import { ActivityLog } from "../src/activity.ts";
import { backupFileName, InvalidBackupError, readBackup } from "../src/backup.ts";
import { encryptText } from "../src/crypto.ts";
import { openDatabase } from "../src/db.ts";
import { EntryStore, LockRefusalError } from "../src/entries.ts";
import { openStorage } from "../src/storage.ts";
import { useTempDataDir } from "./helpers.ts";

/** The Coldbox a backup is made of. */
const sourceDir = useTempDataDir("coldbox-backup-source-");
/** The Coldbox it is restored into. */
const targetDir = useTempDataDir("coldbox-backup-target-");
const NY = "America/New_York";
const MINUTE = 60_000;
/** Tuesday 2026-12-01 at noon in New York. */
const NOON = Date.parse("2026-12-01T12:00-05:00");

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
const OFF = { on: false, blocked: false, locked: false, canTurnOff: false };

/** A store with a key of its own, on fake clocks that start at `NOON`. */
function open(dir: string, makeLog = (db: DatabaseSync) => new ActivityLog(db)) {
  const db = openDatabase(dir);
  const clocks = { now: NOON, monotonic: 0 };
  const key = randomBytes(32);
  const log = makeLog(db);
  const store = new EntryStore(db, key, {
    now: () => clocks.now,
    monotonic: () => clocks.monotonic,
    timeZone: NY,
    activity: log,
  });
  return { db, store, log, clocks, key };
}

/** The log's lines, oldest first, each as the entry's name and the event. */
function linesOf(log: ActivityLog): [string | undefined, ActivityEvent][] {
  return log
    .list({ limit: 500 })
    .lines.reverse()
    .map((line) => [line.entry?.name, line.event]);
}

/** What a restore is to bring back of an entry, apart from its text. */
const kept = ({ name, schedule, lock, createdAt, updatedAt }: EntrySummary) => ({
  name,
  schedule,
  lock,
  createdAt,
  updatedAt,
});

/** Whether an entry is on, blocked and locked. */
const held = ({ status }: EntrySummary) => [status.on, status.blocked, status.locked];

const refused = (err: unknown) => err instanceof LockRefusalError && err.statusCode === 423;

const invalid = (message: RegExp) => (err: unknown) =>
  err instanceof InvalidBackupError && err.statusCode === 400 && message.test(err.message);

/** Whether any file in `dir` holds `text`. */
async function filesHold(dir: string, text: string): Promise<boolean> {
  for (const file of await readdir(dir)) {
    if ((await readFile(path.join(dir, file))).includes(text)) return true;
  }
  return false;
}

test("a backup file holds every entry as stored and the key, without any text, and is logged", () => {
  const { db, store, log, key } = open(sourceDir.path);
  try {
    store.create("Bank", "text-marker-bank", TUESDAY_EVENINGS, TUESDAY_DAYTIME);
    store.turnOn(store.create("card", "text-marker-card").id);
    const before = linesOf(log).length;

    const { name, contents } = store.backup();
    assert.equal(name, "coldbox-backup-2026-12-01-1200.coldbox");
    assert.equal(contents.includes("text-marker"), false);

    const rows = db
      .prepare("SELECT * FROM entries ORDER BY name COLLATE NOCASE")
      .all() as unknown as {
      id: string;
      nonce: Uint8Array;
      ciphertext: Uint8Array;
      tag: Uint8Array;
    }[];
    const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
    const sealed = (row: (typeof rows)[number]) => ({
      id: row.id,
      nonce: base64(row.nonce),
      ciphertext: base64(row.ciphertext),
      tag: base64(row.tag),
    });
    assert.deepEqual(JSON.parse(contents), {
      format: "coldbox-backup",
      version: 1,
      madeAt: "2026-12-01T17:00:00.000Z",
      key: base64(key),
      entries: [
        {
          name: "Bank",
          createdAt: NOON,
          updatedAt: NOON,
          schedule: JSON.stringify(TUESDAY_DAYTIME),
          lock: JSON.stringify(TUESDAY_EVENINGS),
          on: false,
          ...sealed(rows[0]!),
        },
        {
          name: "card",
          createdAt: NOON,
          updatedAt: NOON,
          schedule: '{"type":"always"}',
          lock: '{"type":"none"}',
          on: true,
          ...sealed(rows[1]!),
        },
      ],
    });
    assert.deepEqual(readBackup(contents).key, key);

    assert.deepEqual(linesOf(log).slice(before), [[undefined, { type: "backedUp", entries: 2 }]]);
    // A backup changes no entry.
    assert.deepEqual(db.prepare("SELECT * FROM entries ORDER BY name COLLATE NOCASE").all(), rows);
  } finally {
    db.close();
  }
});

test("a backup file is named for its time in the server's time zone", () => {
  const madeAt = Date.parse("2026-12-09T03:05:59Z");
  assert.equal(backupFileName(madeAt, "UTC"), "coldbox-backup-2026-12-09-0305.coldbox");
  assert.equal(
    backupFileName(madeAt, "America/Los_Angeles"),
    "coldbox-backup-2026-12-08-1905.coldbox",
  );
});

test("a backup restored after a wipe brings back every entry with its schedule and lock, on or off as it was", async () => {
  const clocks = { now: NOON, monotonic: 0 };
  const options = { now: () => clocks.now, monotonic: () => clocks.monotonic, timeZone: NY };
  const texts = ["bank", "card", "diary", "email", "forum"].map((name) => `text-marker-${name}`);

  const until: Lock & { type: "until" } = { type: "until", until: "2026-12-10T14:00:00.000Z" };

  const source = await openStorage(sourceDir.path, options);
  let before: EntrySummary[];
  let file: string;
  try {
    const entries = source.entries;
    entries.turnOn(entries.create("Bank", texts[0]!, TUESDAY_EVENINGS, TUESDAY_DAYTIME).id);
    const card = entries.create("Card", "text-marker-before-edit");
    entries.turnOn(card.id);
    entries.turnOn(entries.create("Diary", texts[2]!, until).id);
    entries.create("Email", texts[3]!, { type: "randomText", words: 4 }, { type: "weekly", blocks: [] });
    const forum = entries.create("Forum", texts[4]!, { type: "delay", minutes: 90 });
    entries.turnOn(forum.id);
    // Its wait is running when the backup is made.
    entries.turnOff(forum.id);
    clocks.now += MINUTE;
    entries.turnOff(card.id);
    entries.update(card.id, { text: texts[1]! });
    entries.turnOn(card.id);

    before = entries.list();
    assert.deepEqual(before.map(held), [
      [true, true, true],
      [true, true, false],
      [true, true, true],
      [false, false, false],
      [true, true, true],
    ]);
    file = entries.backup().contents;
  } finally {
    source.db.close();
  }

  // The wiped volume: an empty data directory, which gets a key of its own.
  clocks.now += 5 * MINUTE;
  const target = await openStorage(targetDir.path, options);
  try {
    assert.equal(target.key.created, true);
    assert.notDeepEqual(target.key.key, source.key.key);

    // Asking what the restore would do changes nothing.
    assert.deepEqual(target.entries.checkRestore(file), {
      madeAt: "2026-12-01T17:01:00.000Z",
      incoming: 5,
      on: 4,
      unreadable: 0,
      timeZone: NY,
    });
    assert.equal(target.entries.count(), 0);
    assert.deepEqual(target.activity.list().lines, []);

    assert.deepEqual(target.entries.restore(file), { added: 5, on: 4, unreadable: 0 });
    const after = target.entries.list();
    assert.deepEqual(after.map(kept), before.map(kept));
    // On or off, blocked and locked as each one was.
    assert.deepEqual(after.map(held), before.map(held));
    // Each is a new entry, under an id of its own.
    const ids = new Set([...before, ...after].map((entry) => entry.id));
    assert.equal(ids.size, 10);

    assert.deepEqual(linesOf(target.activity), [
      [undefined, { type: "restored", added: 5, unreadable: 0 }],
      ...before.flatMap(({ name, status }) => [
        [name, { type: "added", restored: true }],
        ...(status.on ? [[name, { type: "turnedOn" }]] : []),
      ]),
    ]);

    const [bank, card, diary, email, forum] = after.map((entry) => entry.id) as [
      string,
      string,
      string,
      string,
      string,
    ];
    const { entries } = target;
    // The one that was off is readable. The four that were on are blocked.
    assert.equal(entries.reveal(email)?.text, texts[3]);
    for (const id of [bank, card, diary, forum]) assert.throws(() => entries.reveal(id), refused);
    // None of the locked ones can be turned off, loosened or left without a lock.
    assert.throws(() => entries.turnOff(bank), refused);
    assert.throws(() => entries.turnOff(diary), refused);
    for (const id of [bank, diary, forum]) {
      assert.throws(() => entries.setLock(id, { type: "none" }), refused);
      assert.throws(() => entries.setSchedule(id, { type: "weekly", blocks: [] }), refused);
    }

    // Each comes off only the way its lock allows. With no lock, at once.
    assert.equal(entries.turnOff(card)?.status.on, false);
    assert.equal(entries.reveal(card)?.text, texts[1]);
    // With a delay lock, after its whole wait: the one that was running when
    // the backup was made did not come along.
    const waiting = entries.turnOff(forum);
    assert.deepEqual(
      [waiting?.status.on, waiting?.status.lockChangesAt],
      [true, new Date(clocks.now + 90 * MINUTE).toISOString()],
    );
    clocks.now += 89 * MINUTE;
    clocks.monotonic += 89 * MINUTE;
    assert.throws(() => entries.reveal(forum), refused);
    clocks.now += MINUTE;
    clocks.monotonic += MINUTE;
    assert.equal(entries.reveal(forum)?.text, texts[4]);
    // With a time range lock, in its unlocked hours: Tuesday from 20:00.
    assert.throws(() => entries.turnOff(bank), refused);
    clocks.now = Date.parse("2026-12-01T20:30-05:00");
    assert.equal(entries.turnOff(bank)?.status.on, false);
    assert.equal(entries.reveal(bank)?.text, texts[0]);
    // With an until-date lock, when its date passes.
    assert.throws(() => entries.reveal(diary), refused);
    clocks.now = Date.parse(until.until);
    assert.equal(entries.reveal(diary)?.text, texts[2]);
  } finally {
    target.db.close();
  }

  // The texts were sealed again under the new key, not written out. Names
  // are stored in the clear, so finding one shows the scan sees the rows.
  assert.equal(await filesHold(targetDir.path, "Forum"), true);
  assert.equal(await filesHold(targetDir.path, "text-marker"), false);

  // They survive a restart, which reads them with the new key alone.
  const again = await openStorage(targetDir.path, options);
  try {
    const diary = again.entries.list()[2]!;
    assert.deepEqual([diary.lock, diary.status.on], [{ type: "none" }, false]);
    assert.equal(again.entries.reveal(diary.id)?.text, texts[2]);
  } finally {
    again.db.close();
  }
});

test("a restore adds to the entries already here and leaves them unchanged", () => {
  const source = open(sourceDir.path);
  const target = open(targetDir.path);
  try {
    // Made an hour before the entries it will sit beside.
    source.clocks.now -= 60 * MINUTE;
    const delay: Lock = { type: "delay", minutes: 5 };
    source.store.turnOn(source.store.create("Bank", "from the backup", delay).id);
    source.store.create("Notes", "also from the backup");
    const file = source.store.backup().contents;

    const bank = target.store.create("Bank", "already here", TUESDAY_EVENINGS);
    target.store.turnOn(bank.id);
    const spare = target.store.create("Spare", "here and off");
    const here = (entry: { id?: unknown }) => entry.id === bank.id || entry.id === spare.id;
    const rows = () => target.db.prepare("SELECT * FROM entries ORDER BY id").all().filter(here);
    const rowsBefore = rows();
    const listBefore = target.store.list();
    const linesBefore = linesOf(target.log);

    assert.deepEqual(target.store.restore(file), { added: 2, on: 1, unreadable: 0 });

    // Not a byte of the rows that were here has changed.
    assert.deepEqual(rows(), rowsBefore);
    const list = target.store.list();
    assert.deepEqual(list.filter(here), listBefore);
    // An entry with a name that is already here comes in beside it.
    assert.deepEqual(
      list.map((entry) => [entry.name, entry.lock.type, entry.status.on]),
      [
        ["Bank", "delay", true],
        ["Bank", "timeRange", true],
        ["Notes", "none", false],
        ["Spare", "none", false],
      ],
    );
    assert.deepEqual(linesOf(target.log), [
      ...linesBefore,
      [undefined, { type: "restored", added: 2, unreadable: 0 }],
      ["Bank", { type: "added", restored: true }],
      ["Bank", { type: "turnedOn" }],
      ["Notes", { type: "added", restored: true }],
    ]);

    // The one that was locked still is, and so is the one that came in on
    // beside it. Those that are off are readable.
    assert.throws(() => target.store.reveal(bank.id), refused);
    assert.throws(() => target.store.reveal(list[0]!.id), refused);
    assert.equal(target.store.reveal(list[2]!.id)?.text, "also from the backup");
    assert.equal(target.store.reveal(spare.id)?.text, "here and off");

    // Restoring the same file again adds its entries again.
    assert.deepEqual(target.store.restore(file), { added: 2, on: 1, unreadable: 0 });
    assert.equal(target.store.count(), 6);
    assert.deepEqual(rows(), rowsBefore);
  } finally {
    source.db.close();
    target.db.close();
  }
});

test("a restore into the Coldbox the backup was made of is no way past a lock that is on", () => {
  const { db, store } = open(sourceDir.path);
  try {
    const bank = store.create("Bank", "hunter2", { type: "randomText", words: 3 });
    store.turnOn(bank.id);
    const file = store.backup().contents;
    assert.deepEqual(store.restore(file), { added: 1, on: 1, unreadable: 0 });

    const [first, second] = store.list();
    const copy = first?.id === bank.id ? second : first;
    assert.ok(copy);
    assert.deepEqual(copy.lock, { type: "randomText", words: 3 });
    // The copy is as blocked and as locked as the entry it is a copy of.
    assert.deepEqual(held(copy), [true, true, true]);
    assert.throws(() => store.reveal(copy.id), refused);
    assert.throws(() => store.turnOff(copy.id), refused);
    assert.throws(() => store.setLock(copy.id, { type: "none" }), refused);
    assert.throws(() => store.reveal(bank.id), refused);

    // Nor is a file changed to say that the entry was off: its text is
    // bound to on and off, so that entry cannot be read and is left out.
    const changed = file.replace('"on":true', '"on":false');
    assert.notEqual(changed, file);
    assert.deepEqual(store.restore(changed), { added: 0, on: 0, unreadable: 1 });
    assert.equal(store.count(), 2);

    // Typing its own words turns the copy off. The original stays on.
    const words = store.startChallenge(copy.id);
    assert.equal(store.turnOff(copy.id, words?.join(" "))?.status.on, false);
    assert.equal(store.reveal(copy.id)?.text, "hunter2");
    assert.throws(() => store.reveal(bank.id), refused);
  } finally {
    db.close();
  }
});

test("an entry comes in on if it was on, and the hour of the restore says whether it is locked", () => {
  const source = open(sourceDir.path);
  const target = open(targetDir.path);
  try {
    // Tuesday at 21:00, in the lock's unlocked hours and outside the schedule's.
    source.clocks.now = Date.parse("2026-12-01T21:00-05:00");
    const { store } = source;
    const on = store.create("On", "was on, and unlocked", TUESDAY_EVENINGS, TUESDAY_DAYTIME);
    store.turnOn(on.id);
    store.create("Off", "was off", TUESDAY_EVENINGS, TUESDAY_DAYTIME);
    assert.deepEqual(store.list().map(held), [
      [false, false, false],
      [true, false, false],
    ]);
    const evening = store.backup().contents;
    // Wednesday at 10:00: the one that is on is locked now, and not blocked.
    source.clocks.now = Date.parse("2026-12-02T10:00-05:00");
    assert.deepEqual(store.list().map(held), [
      [false, false, false],
      [true, false, true],
    ]);
    const morning = store.backup().contents;

    // Restored at noon on Tuesday, inside both the locked and the blocked
    // hours, the one that was on is locked and blocked, though it was
    // neither when the backup was made.
    assert.deepEqual(target.store.restore(evening), { added: 2, on: 1, unreadable: 0 });
    const atNoon = target.store.list();
    assert.deepEqual(
      atNoon.map((entry) => [entry.name, ...held(entry)]),
      [
        ["Off", false, false, false],
        ["On", true, true, true],
      ],
    );
    assert.equal(target.store.reveal(atNoon[0]!.id)?.text, "was off");
    assert.throws(() => target.store.reveal(atNoon[1]!.id), refused);
    assert.throws(() => target.store.turnOff(atNoon[1]!.id), refused);
    for (const entry of atNoon) target.store.delete(entry.id);

    // Restored on Tuesday at 21:00, the one that was on and locked when the
    // backup was made is on, and can be turned off as it could be there.
    target.clocks.now = Date.parse("2026-12-08T21:00-05:00");
    assert.deepEqual(target.store.restore(morning), { added: 2, on: 1, unreadable: 0 });
    const atNine = target.store.list();
    assert.deepEqual(
      atNine.map((entry) => [entry.name, ...held(entry)]),
      [
        ["Off", false, false, false],
        ["On", true, false, false],
      ],
    );
    assert.equal(target.store.turnOff(atNine[1]!.id)?.status.on, false);
  } finally {
    source.db.close();
    target.db.close();
  }
});

test("an until-date lock whose date passed before the restore comes in as no lock, and off", () => {
  const source = open(sourceDir.path);
  const target = open(targetDir.path);
  try {
    const ahead: Lock & { type: "until" } = { type: "until", until: "2026-12-20T14:00:00.000Z" };
    source.store.turnOn(source.store.create("Ahead", "hunter2", ahead).id);
    const past: Lock = { type: "until", until: "2026-12-02T14:00:00.000Z" };
    source.store.turnOn(source.store.create("Past", "hunter3", past).id);
    const file = source.store.backup().contents;

    target.clocks.now = Date.parse("2026-12-05T12:00-05:00");
    assert.deepEqual(target.store.checkRestore(file).on, 1);
    assert.deepEqual(target.store.restore(file), { added: 2, on: 1, unreadable: 0 });
    const list = target.store.list();
    assert.deepEqual(
      list.map((entry) => [entry.name, entry.lock, entry.status]),
      [
        [
          "Ahead",
          ahead,
          {
            on: true,
            blocked: true,
            locked: true,
            canTurnOff: false,
            blockChangesAt: ahead.until,
            lockChangesAt: ahead.until,
          },
        ],
        ["Past", { type: "none" }, OFF],
      ],
    );
    assert.deepEqual(
      target.db.prepare("SELECT lock FROM entries ORDER BY name").all().map((row) => row.lock),
      [JSON.stringify(ahead), '{"type":"none"}'],
    );

    // Nothing is left for time to do to the lock that was already over.
    const lines = linesOf(target.log);
    assert.deepEqual(lines, [
      [undefined, { type: "restored", added: 2, unreadable: 0 }],
      ["Ahead", { type: "added", restored: true }],
      ["Ahead", { type: "turnedOn" }],
      ["Past", { type: "added", restored: true }],
    ]);
    target.store.settle();
    assert.deepEqual(linesOf(target.log), lines);
    assert.equal(target.store.reveal(list[1]!.id)?.text, "hunter3");

    // The one whose date is still ahead came in on, and is locked until it.
    assert.throws(() => target.store.reveal(list[0]!.id), refused);
    assert.throws(() => target.store.turnOff(list[0]!.id), refused);
    target.clocks.now = Date.parse(ahead.until);
    target.store.settle();
    assert.deepEqual(linesOf(target.log).at(-1), ["Ahead", { type: "turnedOff", by: "date" }]);
    assert.equal(target.store.reveal(list[0]!.id)?.text, "hunter2");
  } finally {
    source.db.close();
    target.db.close();
  }
});

test("entries in a backup that cannot be read are left out, and counted", () => {
  const source = open(sourceDir.path);
  const target = open(targetDir.path);
  try {
    const words: Lock = { type: "randomText", words: 50 };
    for (const name of ["A", "B", "C", "D", "E"]) {
      source.store.turnOn(source.store.create(name, `text of ${name}`, words).id);
    }
    const file = JSON.parse(source.store.backup().contents) as {
      entries: Record<string, unknown>[];
    };
    const [a, b, c, d] = file.entries as [
      Record<string, unknown>,
      Record<string, unknown>,
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    // The text is bound to the lock and to on and off, so changing either
    // in the file does not bring the entry in under the new one.
    a.lock = '{"type":"none"}';
    b.on = false;
    c.lock = '{"type":"sometimes"}';
    const ciphertext = Buffer.from(d.ciphertext as string, "base64");
    ciphertext[0]! ^= 1;
    d.ciphertext = ciphertext.toString("base64");
    // Sealed by hand with the backup's key, under a lock that would never
    // let it be turned off again. No entry can be given such a lock.
    const never = JSON.stringify({
      type: "timeRange",
      mode: "lock",
      days: [0, 1, 2, 3, 4, 5, 6],
      start: "00:00",
      end: "00:00",
    });
    const forged = encryptText(
      source.key,
      "forged",
      Buffer.from(`coldbox/entry/v1/forged/lock/off/${never}/schedule/{"type":"always"}`),
    );
    file.entries.push({
      ...file.entries[4],
      id: "forged",
      name: "Forged",
      lock: never,
      schedule: '{"type":"always"}',
      on: false,
      nonce: Buffer.from(forged.nonce).toString("base64"),
      ciphertext: Buffer.from(forged.ciphertext).toString("base64"),
      tag: Buffer.from(forged.tag).toString("base64"),
    });
    const changed = JSON.stringify(file);

    assert.deepEqual(target.store.checkRestore(changed), {
      madeAt: "2026-12-01T17:00:00.000Z",
      incoming: 1,
      on: 1,
      unreadable: 5,
      timeZone: NY,
    });
    assert.deepEqual(target.store.restore(changed), { added: 1, on: 1, unreadable: 5 });
    assert.deepEqual(
      target.store.list().map((entry) => [entry.name, entry.lock, entry.status]),
      [["E", words, { on: true, blocked: true, locked: true, canTurnOff: true }]],
    );
    assert.deepEqual(linesOf(target.log), [
      [undefined, { type: "restored", added: 1, unreadable: 5 }],
      ["E", { type: "added", restored: true }],
      ["E", { type: "turnedOn" }],
    ]);
  } finally {
    source.db.close();
    target.db.close();
  }
});

test("a file that is not a whole backup is refused, and nothing is added", () => {
  const source = open(sourceDir.path);
  const target = open(targetDir.path);
  try {
    source.store.create("Bank", "hunter2");
    const contents = source.store.backup().contents;
    const good = JSON.parse(contents) as Record<string, unknown> & {
      key: string;
      entries: Record<string, unknown>[];
    };
    const withEntry = (changes: Record<string, unknown>) => ({
      ...good,
      entries: [{ ...good.entries[0], ...changes }],
    });
    const cases: [string, unknown, RegExp][] = [
      ["no JSON", "hunter2", /^This file is not a Coldbox backup\.$/],
      ["half a file", contents.slice(0, contents.length / 2), /not a Coldbox backup/],
      ["a list", [], /not a Coldbox backup/],
      ["another app's file", { entries: [] }, /not a Coldbox backup/],
      ["a newer version", { ...good, version: 2 }, /made by a newer version of Coldbox/],
      ["no version", { ...good, version: undefined }, /in a form that this version/],
      ["no date", { ...good, madeAt: "yesterday" }, /damaged: it does not say when it was made/],
      ["half a key", { ...good, key: good.key.slice(0, 20) }, /damaged: its key is missing/],
      ["a key that is not base64", { ...good, key: `!${good.key.slice(1)}` }, /its key is missing/],
      ["no entries", { ...good, entries: undefined }, /damaged: it has no list of entries/],
      ["an entry that is a word", { ...good, entries: ["Bank"] }, /entry 1 is not an entry/],
      ["an entry with no id", withEntry({ id: "" }), /entry 1 has no id/],
      ["an entry with a blank name", withEntry({ name: " " }), /entry 1 has no name/],
      ["a date no clock reaches", withEntry({ updatedAt: 9e15 }), /entry 1 has no dates/],
      ["on in a word", withEntry({ on: "yes" }), /entry 1 does not say whether it is on/],
      ["a lock that is not text", withEntry({ lock: { type: "none" } }), /no schedule or no lock/],
      ["no text", withEntry({ ciphertext: undefined }), /entry 1 has no encrypted text/],
      ["a short nonce", withEntry({ nonce: "AAAA" }), /entry 1 has no encrypted text/],
      ["a short tag", withEntry({ tag: "" }), /entry 1 has no encrypted text/],
    ];
    for (const [label, file, message] of cases) {
      const text = typeof file === "string" ? file : JSON.stringify(file);
      assert.throws(() => target.store.checkRestore(text), invalid(message), label);
      assert.throws(() => target.store.restore(text), invalid(message), label);
    }
    assert.equal(target.store.count(), 0);
    assert.deepEqual(linesOf(target.log), []);

    // The file as it was made is a backup, with or without its last line break.
    assert.equal(target.store.checkRestore(contents.trimEnd()).incoming, 1);
  } finally {
    source.db.close();
    target.db.close();
  }
});

test("no backup leaves without its line, and a restore that cannot be logged adds nothing", () => {
  /** A log that can be made to fail, as a full disk would make it. */
  let failing = false;
  class FailingLog extends ActivityLog {
    override record(...args: Parameters<ActivityLog["record"]>): void {
      // The restore's own line goes through; the second entry's does not.
      if (failing && args[2]?.name !== "A" && args[1].type !== "restored") {
        throw new Error("the log is not writable");
      }
      super.record(...args);
    }
  }
  const source = open(sourceDir.path);
  const target = open(targetDir.path, (db) => new FailingLog(db));
  try {
    for (const name of ["A", "B", "C"]) source.store.create(name, `text of ${name}`);
    const file = source.store.backup().contents;
    target.store.create("Here", "hunter2");
    const before = linesOf(target.log);

    failing = true;
    assert.throws(() => target.store.backup(), /not writable/);
    assert.throws(() => target.store.restore(file), /not writable/);

    failing = false;
    assert.deepEqual(
      target.store.list().map((entry) => entry.name),
      ["Here"],
    );
    assert.deepEqual(linesOf(target.log), before);
    assert.deepEqual(target.store.restore(file), { added: 3, on: 0, unreadable: 0 });
  } finally {
    source.db.close();
    target.db.close();
  }
});
