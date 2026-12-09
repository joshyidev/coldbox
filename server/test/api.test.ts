import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import type { FastifyInstance } from "fastify";
import type {
  ActivityResponse,
  ChallengeResponse,
  EntrySummary,
  ErrorResponse,
  ListEntriesResponse,
  Lock,
  RestoreCheckResponse,
  RestoreResponse,
  RevealedEntry,
  Schedule,
} from "@coldbox/shared";
import { BACKUP_MAX_BYTES, CLOCK_HEADER } from "@coldbox/shared";
import { ActivityLog } from "../src/activity.ts";
import { buildApp } from "../src/app.ts";
import { openDatabase } from "../src/db.ts";
import { EntryStore } from "../src/entries.ts";
import { useTempDataDir } from "./helpers.ts";

const dataDir = useTempDataDir("coldbox-api-");
let db: DatabaseSync;
let store: EntryStore;
let app: FastifyInstance;
/** The fake clock; starts on Tuesday 2026-12-01 at noon in New York. */
let clock: number;
/** The fake monotonic clock, in milliseconds. */
let monotonic: number;
const MINUTE = 60_000;

beforeEach(async () => {
  clock = Date.parse("2026-12-01T12:00-05:00");
  monotonic = 0;
  db = openDatabase(dataDir.path);
  const activity = new ActivityLog(db);
  store = new EntryStore(db, randomBytes(32), {
    now: () => clock,
    monotonic: () => monotonic,
    timeZone: "America/New_York",
    activity,
  });
  app = await buildApp({ entries: store, activity });
});

afterEach(async () => {
  await app.close();
  db.close();
});

async function createEntry(
  name: string,
  text: string,
  lock?: Lock,
  schedule?: Schedule,
): Promise<EntrySummary> {
  const res = await app.inject({
    method: "POST",
    url: "/api/entries",
    payload: { name, text, ...(lock && { lock }), ...(schedule && { schedule }) },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json<EntrySummary>();
}

/** Adds an entry and turns it on, as its owner would to put its lock in force. */
async function createOn(...args: Parameters<typeof createEntry>): Promise<EntrySummary> {
  const { id } = await createEntry(...args);
  const res = await app.inject({ method: "POST", url: `/api/entries/${id}/on` });
  assert.equal(res.statusCode, 200, res.body);
  return res.json<EntrySummary>();
}

test("an entry goes through add, list, reveal, edit, rename and delete", async () => {
  const created = await createEntry("Bank", "hunter2");
  assert.equal(created.name, "Bank");
  assert.equal("text" in created, false);

  const list = await app.inject({ method: "GET", url: "/api/entries" });
  assert.deepEqual(list.json<ListEntriesResponse>(), {
    entries: [created],
    timeZone: "America/New_York",
  });
  assert.equal(list.body.includes("hunter2"), false);

  const revealed = await app.inject({ method: "POST", url: `/api/entries/${created.id}/reveal` });
  assert.equal(revealed.statusCode, 200);
  assert.equal(revealed.headers["cache-control"], "no-store");
  assert.equal(revealed.json<RevealedEntry>().text, "hunter2");

  const edited = await app.inject({
    method: "PATCH",
    url: `/api/entries/${created.id}`,
    payload: { text: "new text\nsecond line" },
  });
  assert.equal(edited.statusCode, 200, edited.body);
  assert.equal("text" in edited.json(), false);

  const renamed = await app.inject({
    method: "PATCH",
    url: `/api/entries/${created.id}`,
    payload: { name: "Savings" },
  });
  assert.equal(renamed.json<EntrySummary>().name, "Savings");

  const after = await app.inject({ method: "POST", url: `/api/entries/${created.id}/reveal` });
  assert.deepEqual(
    { name: after.json<RevealedEntry>().name, text: after.json<RevealedEntry>().text },
    { name: "Savings", text: "new text\nsecond line" },
  );

  const deleted = await app.inject({ method: "DELETE", url: `/api/entries/${created.id}` });
  assert.equal(deleted.statusCode, 204);
  const gone = await app.inject({ method: "POST", url: `/api/entries/${created.id}/reveal` });
  assert.equal(gone.statusCode, 404);
  assert.deepEqual(gone.json(), { error: "No such entry" });
});

test("unknown entries get a 404 on every route", async () => {
  for (const [method, url, payload] of [
    ["POST", "/api/entries/nope/reveal", undefined],
    ["PATCH", "/api/entries/nope", { name: "x" }],
    ["DELETE", "/api/entries/nope", undefined],
    ["PUT", "/api/entries/nope/lock", { lock: { type: "none" } }],
    ["PUT", "/api/entries/nope/schedule", { schedule: { type: "always" } }],
    ["POST", "/api/entries/nope/off", undefined],
    ["POST", "/api/entries/nope/on", undefined],
    ["POST", "/api/entries/nope/lock/challenge", undefined],
  ] as const) {
    const res = await app.inject({ method, url, payload });
    assert.equal(res.statusCode, 404, `${method} ${url}`);
  }
});

test("rejects invalid entries with a 400 and an error message", async () => {
  const cases: [string, "POST" | "PATCH", unknown][] = [
    ["missing text", "POST", { name: "Bank" }],
    ["empty text", "POST", { name: "Bank", text: "" }],
    ["blank name", "POST", { name: "   ", text: "x" }],
    ["name too long", "POST", { name: "n".repeat(201), text: "x" }],
    ["text too long", "POST", { name: "Bank", text: "t".repeat(501) }],
    ["edited text too long", "PATCH", { text: "t".repeat(501) }],
    ["empty patch", "PATCH", {}],
    ["blank rename", "PATCH", { name: " " }],
  ];
  const { id } = await createEntry("Bank", "hunter2");
  for (const [label, method, payload] of cases) {
    const url = method === "POST" ? "/api/entries" : `/api/entries/${id}`;
    const res = await app.inject({ method, url, payload: payload as object });
    assert.equal(res.statusCode, 400, label);
    assert.equal(typeof res.json<{ error: unknown }>().error, "string", label);
  }
  // Nothing was added or changed.
  assert.equal(db.prepare("SELECT count(*) AS n FROM entries").get()?.n, 1);
});

test("an entry that fails to decrypt gives a 500 that says why", async () => {
  const { id } = await createEntry("Bank", "hunter2");
  db.prepare("UPDATE entries SET tag = zeroblob(16) WHERE id = ?").run(id);

  const res = await app.inject({ method: "POST", url: `/api/entries/${id}/reveal` });
  assert.equal(res.statusCode, 500);
  assert.match(res.json<{ error: string }>().error, /could not be decrypted/);
});

test("answers only requests addressed to this computer", async () => {
  await createEntry("Bank", "hunter2");
  const allowed = [
    { host: "127.0.0.1:8443" },
    { host: "localhost:8443" },
    { host: "LOCALHOST:9000" },
    { host: "[::1]:8443" },
    { host: "localhost:5173", origin: "http://localhost:5173" },
  ];
  const refused = [
    { host: "evil.example:8443" },
    { host: "127.0.0.1.evil.example:8443" },
    { host: "0.0.0.0:8443" },
    { host: "127.0.0.1:8443", origin: "https://evil.example" },
    { host: "127.0.0.1:8443", origin: "null" },
  ];
  for (const headers of allowed) {
    const res = await app.inject({ method: "GET", url: "/api/entries", headers });
    assert.equal(res.statusCode, 200, JSON.stringify(headers));
  }
  for (const headers of refused) {
    const res = await app.inject({ method: "GET", url: "/api/entries", headers });
    assert.equal(res.statusCode, 403, JSON.stringify(headers));
    assert.equal(res.body.includes("Bank"), false);
  }
});

test("unknown API routes get a JSON 404", async () => {
  const res = await app.inject({ method: "GET", url: "/api/nothing-here" });
  assert.equal(res.statusCode, 404);
  assert.deepEqual(res.json(), { error: "Not found" });
});

test("an entry's text holds 500 characters, counting an emoji as one", async () => {
  // Each of these is one character and two UTF-16 units.
  for (const [text, status] of [
    ["t".repeat(500), 201],
    ["🧊".repeat(500), 201],
    ["🧊".repeat(501), 400],
  ] as const) {
    const res = await app.inject({
      method: "POST",
      url: "/api/entries",
      payload: { name: "Notes", text },
    });
    assert.equal(res.statusCode, status, `${[...text].length} of ${text[0] === "t" ? "t" : "emoji"}`);
  }
});

test("a longer text saved under an older limit is still shown, and can be cut to fit", async () => {
  const long = "t".repeat(2000);
  const { id } = store.create("Old notes", long);

  const shown = await app.inject({ method: "POST", url: `/api/entries/${id}/reveal` });
  assert.equal(shown.statusCode, 200, shown.body);
  assert.equal(shown.json<RevealedEntry>().text, long);

  // Saved again as it is, it no longer fits; the name can still change.
  const same = await app.inject({ method: "PATCH", url: `/api/entries/${id}`, payload: { text: long } });
  assert.equal(same.statusCode, 400);
  const renamed = await app.inject({ method: "PATCH", url: `/api/entries/${id}`, payload: { name: "Notes" } });
  assert.equal(renamed.statusCode, 200, renamed.body);

  const cut = await app.inject({ method: "PATCH", url: `/api/entries/${id}`, payload: { text: long.slice(0, 500) } });
  assert.equal(cut.statusCode, 200, cut.body);
});

test("every page address gets the frontend, so a tab survives a reload", async () => {
  const webRoot = path.join(dataDir.path, "web");
  const html = "<!doctype html><title>Coldbox</title>";
  await mkdir(webRoot);
  await writeFile(path.join(webRoot, "index.html"), html);
  const withWeb = await buildApp({
    entries: new EntryStore(db, randomBytes(32)),
    activity: new ActivityLog(db),
    webRoot,
  });
  try {
    for (const url of ["/", "/activity", "/settings"]) {
      const res = await withWeb.inject({ method: "GET", url });
      assert.equal(res.statusCode, 200, url);
      assert.match(String(res.headers["content-type"]), /^text\/html/, url);
      assert.equal(res.body, html, url);
    }
    // The frontend never stands in for an API route or answers a write.
    const api = await withWeb.inject({ method: "GET", url: "/api/nothing-here" });
    assert.equal(api.statusCode, 404);
    assert.deepEqual(api.json(), { error: "Not found" });
    const post = await withWeb.inject({ method: "POST", url: "/settings" });
    assert.equal(post.statusCode, 404);
  } finally {
    await withWeb.close();
  }
});

test("a blocked and locked entry refuses with a 423 that says what it is waiting for", async () => {
  // Locked except on Tuesdays from 20:00 to 22:00, and blocked at all times.
  const lock: Lock = { type: "timeRange", mode: "unlock", days: [2], start: "20:00", end: "22:00" };
  const entry = await createOn("Bank", "hunter2", lock);
  assert.deepEqual(entry.lock, lock);
  assert.deepEqual(entry.schedule, { type: "always" });
  assert.deepEqual([entry.status.blocked, entry.status.locked], [true, true]);

  // The block does not end by itself, so there is no time to give.
  const reveal = await app.inject({ method: "POST", url: `/api/entries/${entry.id}/reveal` });
  assert.equal(reveal.statusCode, 423);
  assert.deepEqual(reveal.json(), {
    error: "This entry is blocked. It can be turned off from Tue, Dec 1, 2026, 20:00 EST.",
  } satisfies ErrorResponse);
  assert.equal(reveal.body.includes("hunter2"), false);
  // A reader that asks for the 12-hour clock gets the time on it.
  const reveal12 = await app.inject({
    method: "POST",
    url: `/api/entries/${entry.id}/reveal`,
    headers: { [CLOCK_HEADER]: "12" },
  });
  assert.equal(reveal12.statusCode, 423);
  assert.deepEqual(reveal12.json(), {
    error: "This entry is blocked. It can be turned off from Tue, Dec 1, 2026, 8:00 PM EST.",
  } satisfies ErrorResponse);
  const edit = await app.inject({
    method: "PATCH",
    url: `/api/entries/${entry.id}`,
    payload: { text: "changed" },
  });
  assert.equal(edit.statusCode, 423);
  assert.equal(edit.json<ErrorResponse>().changesAt, undefined);

  // What the lock refuses says when the entry unlocks.
  for (const [method, url, payload] of [
    ["POST", `/api/entries/${entry.id}/off`, undefined],
    ["PUT", `/api/entries/${entry.id}/lock`, { lock: { type: "none" } }],
    ["PUT", `/api/entries/${entry.id}/schedule`, { schedule: { type: "weekly", blocks: [] } }],
  ] as const) {
    const res = await app.inject({ method, url, payload });
    assert.equal(res.statusCode, 423, `${method} ${url}`);
    assert.equal(res.json<ErrorResponse>().changesAt, "2026-12-02T01:00:00.000Z", `${method} ${url}`);
  }

  const renamed = await app.inject({
    method: "PATCH",
    url: `/api/entries/${entry.id}`,
    payload: { name: "Savings" },
  });
  assert.equal(renamed.statusCode, 200);

  // In the unlocked hours the entry can be turned off, and it stays off.
  clock = Date.parse("2026-12-01T21:00-05:00");
  const off = await app.inject({ method: "POST", url: `/api/entries/${entry.id}/off` });
  assert.equal(off.statusCode, 200, off.body);
  assert.equal(off.json<EntrySummary>().status.on, false);
  clock = Date.parse("2026-12-02T12:00-05:00");
  const revealed = await app.inject({ method: "POST", url: `/api/entries/${entry.id}/reveal` });
  assert.equal(revealed.json<RevealedEntry>().text, "hunter2");

  const on = await app.inject({ method: "POST", url: `/api/entries/${entry.id}/on` });
  assert.equal(on.json<EntrySummary>().status.blocked, true);
});

test("a weekly schedule blocks the text in its blocks, and can only gain blocked time while locked", async () => {
  const daytime: Schedule = { type: "weekly", blocks: [{ days: [2], start: "09:00", end: "17:00" }] };
  const entry = await createOn("Bank", "hunter2", { type: "randomText", words: 3 }, daytime);
  assert.deepEqual(entry.schedule, daytime);
  const reveal = () => app.inject({ method: "POST", url: `/api/entries/${entry.id}/reveal` });
  const setSchedule = (schedule: unknown) =>
    app.inject({ method: "PUT", url: `/api/entries/${entry.id}/schedule`, payload: { schedule } });

  const blocked = await reveal();
  assert.equal(blocked.statusCode, 423);
  assert.deepEqual(blocked.json(), {
    error: "This entry is blocked. The block ends Tue, Dec 1, 2026, 17:00 EST.",
    changesAt: "2026-12-01T22:00:00.000Z",
  } satisfies ErrorResponse);

  // Between blocks the text is out, and the entry is still locked.
  clock = Date.parse("2026-12-01T18:00-05:00");
  assert.equal((await reveal()).json<RevealedEntry>().text, "hunter2");

  const fewer = await setSchedule({ type: "weekly", blocks: [{ days: [2], start: "09:00", end: "12:00" }] });
  assert.equal(fewer.statusCode, 423);
  assert.match(fewer.json<ErrorResponse>().error, /blocked time can only be added, not removed/);

  const more = await setSchedule({
    type: "weekly",
    blocks: [{ days: [2, 1, 2], start: "09:00", end: "19:00" }],
  });
  assert.equal(more.statusCode, 200, more.body);
  assert.deepEqual(more.json<EntrySummary>().schedule, {
    type: "weekly",
    blocks: [{ days: [1, 2], start: "09:00", end: "19:00" }],
  });
  assert.equal(more.json<EntrySummary>().status.blocked, true);
  assert.equal((await reveal()).statusCode, 423);

  const always = await setSchedule({ type: "always" });
  assert.deepEqual(always.json<EntrySummary>().schedule, { type: "always" });

  // With no lock, an entry's schedule is free to change, and does not turn it on.
  const free = await createEntry("Notes", "x", undefined, daytime);
  assert.equal(free.status.on, false);
  const cleared = await app.inject({
    method: "PUT",
    url: `/api/entries/${free.id}/schedule`,
    payload: { schedule: { type: "weekly", blocks: [] } },
  });
  assert.equal(cleared.statusCode, 200, cleared.body);
  assert.equal(cleared.json<EntrySummary>().status.on, false);
});

test("a new entry starts off whatever its lock, and saving a lock leaves it on or off", async () => {
  const entry = await createEntry("Bank", "hunter2", { type: "delay", minutes: 60 });
  assert.equal(entry.status.on, false);
  const setLock = (lock: Lock) =>
    app.inject({ method: "PUT", url: `/api/entries/${entry.id}/lock`, payload: { lock } });

  const changed = await setLock({ type: "randomText", words: 4 });
  assert.equal(changed.statusCode, 200, changed.body);
  assert.equal(changed.json<EntrySummary>().status.on, false);

  await app.inject({ method: "POST", url: `/api/entries/${entry.id}/on` });
  const tightened = await setLock({ type: "randomText", words: 6 });
  assert.equal(tightened.statusCode, 200, tightened.body);
  assert.deepEqual(
    [tightened.json<EntrySummary>().status.on, tightened.json<EntrySummary>().status.locked],
    [true, true],
  );
});

test("a blocked and locked entry can be deleted, and its text is not sent", async () => {
  const lock: Lock = { type: "timeRange", mode: "unlock", days: [2], start: "20:00", end: "22:00" };
  const entry = await createOn("Bank", "hunter2", lock);
  assert.deepEqual([entry.status.blocked, entry.status.locked], [true, true]);

  const deleted = await app.inject({ method: "DELETE", url: `/api/entries/${entry.id}` });
  assert.equal(deleted.statusCode, 204, deleted.body);
  assert.equal(deleted.body, "");
  const list = await app.inject({ method: "GET", url: "/api/entries" });
  assert.deepEqual(list.json<ListEntriesResponse>().entries, []);
});

test("an entry with no lock that is on gets a lock only once it is off", async () => {
  const entry = await createOn("Notes", "x");
  const setLock = () =>
    app.inject({
      method: "PUT",
      url: `/api/entries/${entry.id}/lock`,
      payload: { lock: { type: "randomText", words: 4 } },
    });

  const refused = await setLock();
  assert.equal(refused.statusCode, 409, refused.body);
  assert.match(refused.json<ErrorResponse>().error, /Turn it off first/);

  await app.inject({ method: "POST", url: `/api/entries/${entry.id}/off` });
  const locked = await setLock();
  assert.equal(locked.statusCode, 200, locked.body);
  assert.equal(locked.json<EntrySummary>().status.on, false);
});

test("a lock can be tightened while locked, and loosened only while unlocked", async () => {
  const until = (iso: string): Lock => ({ type: "until", until: iso });
  const entry = await createOn("Bank", "hunter2", until("2026-12-10T14:00:00.000Z"));
  const setLock = (lock: Lock) =>
    app.inject({ method: "PUT", url: `/api/entries/${entry.id}/lock`, payload: { lock } });

  const earlier = await setLock(until("2026-12-05T14:00:00.000Z"));
  assert.equal(earlier.statusCode, 423);
  assert.match(earlier.json<ErrorResponse>().error, /the date can only be moved later/);

  const later = await setLock(until("2026-12-20T14:00:00.000Z"));
  assert.equal(later.statusCode, 200, later.body);
  assert.deepEqual(later.json<EntrySummary>().lock, until("2026-12-20T14:00:00.000Z"));

  clock = Date.parse("2026-12-20T14:00:00.000Z");
  const removed = await setLock({ type: "none" });
  assert.equal(removed.statusCode, 200, removed.body);
  assert.deepEqual(removed.json<EntrySummary>().status, {
    on: false,
    blocked: false,
    locked: false,
    canTurnOff: false,
  });

  // Once its date has passed, an until-date lock is no lock, on an entry
  // that was on and on one that was off alike.
  const wasOn = await createOn("Old", "x", until("2026-12-21T14:00:00.000Z"));
  const wasOff = await createEntry("Older", "x", until("2026-12-21T14:00:00.000Z"));
  clock = Date.parse("2026-12-21T14:00:00.000Z");
  const listed = (await app.inject({ method: "GET", url: "/api/entries" })).json<ListEntriesResponse>();
  for (const { id } of [wasOn, wasOff]) {
    const entry = listed.entries.find((e) => e.id === id);
    assert.deepEqual(entry?.lock, { type: "none" });
    assert.deepEqual(entry?.status, { on: false, blocked: false, locked: false, canTurnOff: false });

    // Turned back on, it has no lock to hold it on.
    const on = await app.inject({ method: "POST", url: `/api/entries/${id}/on` });
    assert.equal(on.statusCode, 200, on.body);
    assert.deepEqual(on.json<EntrySummary>().lock, { type: "none" });
    assert.equal(on.json<EntrySummary>().status.locked, false);
    const off = await app.inject({ method: "POST", url: `/api/entries/${id}/off` });
    assert.equal(off.statusCode, 200, off.body);
    assert.equal(off.json<EntrySummary>().status.on, false);
  }
});

test("rejects malformed or impossible locks and schedules with a 400 and changes nothing", async () => {
  const range = { type: "timeRange", mode: "lock", days: [1], start: "09:00", end: "17:00" };
  const cases: [object, RegExp][] = [
    [{ lock: { type: "forever" } }, /lock type must be/],
    [{ lock: "timeRange" }, /must be object/],
    [{ lock: { ...range, mode: "sometimes" } }, /needs a mode/],
    [{ lock: { ...range, days: [0, 1, 2, 3, 4, 5, 6], end: "09:00" } }, /no unlocked hours/],
    [{ lock: { type: "until", until: "2026-11-01T00:00:00Z" } }, /must be in the future/],
    [{ schedule: "weekly" }, /must be object/],
    [{ schedule: { type: "weekly" } }, /needs a list of blocks/],
    [{ schedule: { type: "weekly", blocks: [{ days: [9], start: "09:00", end: "10:00" }] } }, /Block 1 needs at least one day/],
    // A good lock does not carry a bad schedule in, or the other way round.
    [{ lock: range, schedule: { type: "sometimes" } }, /schedule type must be/],
    [{ lock: { type: "forever" }, schedule: { type: "always" } }, /lock type must be/],
  ];
  for (const [settings, message] of cases) {
    const res = await app.inject({
      method: "POST",
      url: "/api/entries",
      payload: { name: "Bank", text: "x", ...settings },
    });
    assert.equal(res.statusCode, 400, JSON.stringify(settings));
    assert.match(res.json<ErrorResponse>().error, message, JSON.stringify(settings));
  }
  assert.equal(db.prepare("SELECT count(*) AS n FROM entries").get()?.n, 0);

  const { id } = await createEntry("Bank", "x");
  const badLock = await app.inject({
    method: "PUT",
    url: `/api/entries/${id}/lock`,
    payload: { lock: { ...range, days: [9] } },
  });
  assert.equal(badLock.statusCode, 400);
  assert.match(badLock.json<ErrorResponse>().error, /The time range needs at least one day/);
  for (const payload of [{}, { schedule: { type: "weekly", blocks: [{ ...range }] } }, { lock: { type: "none" } }]) {
    const badSchedule = await app.inject({ method: "PUT", url: `/api/entries/${id}/schedule`, payload });
    assert.equal(badSchedule.statusCode, 400, JSON.stringify(payload));
  }
  const list = await app.inject({ method: "GET", url: "/api/entries" });
  const [unchanged] = list.json<ListEntriesResponse>().entries;
  assert.deepEqual([unchanged?.lock, unchanged?.schedule], [{ type: "none" }, { type: "always" }]);
});

test("an entry with a random text lock turns off with the words of its current challenge", async () => {
  const entry = await createOn("Bank", "hunter2", { type: "randomText", words: 5 });
  const url = `/api/entries/${entry.id}`;
  const challenge = () => app.inject({ method: "POST", url: `${url}/lock/challenge` });
  const turnOff = (payload?: object) =>
    app.inject({ method: "POST", url: `${url}/off`, ...(payload && { payload }) });

  const reveal = await app.inject({ method: "POST", url: `${url}/reveal` });
  assert.equal(reveal.statusCode, 423);
  assert.deepEqual(reveal.json(), {
    error: "This entry is blocked. Typing 5 random words turns it off.",
  } satisfies ErrorResponse);

  const first = await challenge();
  assert.equal(first.statusCode, 200, first.body);
  const { words } = first.json<ChallengeResponse>();
  assert.equal(words.length, 5);

  // A request with no answer is a wrong answer, and uses up the words.
  const noAnswer = await turnOff();
  assert.equal(noAnswer.statusCode, 423);
  assert.equal(noAnswer.json<ErrorResponse>().error, "The words did not match. Each attempt needs new words.");
  const late = await turnOff({ answer: words.join(" ") });
  assert.equal(late.statusCode, 423);
  assert.match(late.json<ErrorResponse>().error, /Ask for new words first/);

  const second = (await challenge()).json<ChallengeResponse>();
  const off = await turnOff({ answer: second.words.join(" ") });
  assert.equal(off.statusCode, 200, off.body);
  assert.equal(off.json<EntrySummary>().status.on, false);
  const revealed = await app.inject({ method: "POST", url: `${url}/reveal` });
  assert.equal(revealed.json<RevealedEntry>().text, "hunter2");

  // Only an entry that is on with a random text lock has words to type.
  assert.equal((await challenge()).statusCode, 409);
  const other = await createEntry("Other", "x");
  const noWords = await app.inject({ method: "POST", url: `/api/entries/${other.id}/lock/challenge` });
  assert.equal(noWords.statusCode, 409);

  const tooLong = await turnOff({ answer: "a".repeat(10_001) });
  assert.equal(tooLong.statusCode, 400);
});

test("an entry with a delay lock turns off when its wait ends, which moving the system clock does not hasten", async () => {
  const entry = await createOn("Bank", "hunter2", { type: "delay", minutes: 90 });
  const reveal = () => app.inject({ method: "POST", url: `/api/entries/${entry.id}/reveal` });

  const before = await reveal();
  assert.equal(before.statusCode, 423);
  assert.equal(
    before.json<ErrorResponse>().error,
    "This entry is blocked. Asking to turn it off starts a wait of 1 hour 30 minutes.",
  );

  const started = await app.inject({ method: "POST", url: `/api/entries/${entry.id}/off` });
  assert.equal(started.statusCode, 200, started.body);
  assert.deepEqual(started.json<EntrySummary>().status, {
    on: true,
    blocked: true,
    locked: true,
    canTurnOff: false,
    blockChangesAt: "2026-12-01T18:30:00.000Z",
    lockChangesAt: "2026-12-01T18:30:00.000Z",
  });

  clock = Date.parse("2026-12-31T12:00-05:00");
  monotonic += 89 * MINUTE;
  const early = await reveal();
  assert.equal(early.statusCode, 423);
  assert.deepEqual(early.json(), {
    error: "This entry is blocked. The wait ends Thu, Dec 31, 2026, 12:01 EST.",
    changesAt: "2026-12-31T17:01:00.000Z",
  } satisfies ErrorResponse);

  monotonic += MINUTE;
  const after = await reveal();
  assert.equal(after.statusCode, 200, after.body);
  assert.equal(after.json<RevealedEntry>().text, "hunter2");
});

test("the activity log lists what happened, newest first and a page at a time", async () => {
  const empty = await app.inject({ method: "GET", url: "/api/activity" });
  assert.deepEqual(empty.json<ActivityResponse>(), {
    lines: [],
    more: false,
    timeZone: "America/New_York",
  });

  const entry = await createOn("Bank", "hunter2", undefined, {
    type: "weekly",
    blocks: [{ days: [2], start: "09:00", end: "17:00" }],
  });
  clock += MINUTE;
  const blocked = await app.inject({ method: "POST", url: `/api/entries/${entry.id}/reveal` });
  assert.equal(blocked.statusCode, 423);
  await app.inject({ method: "POST", url: `/api/entries/${entry.id}/off` });
  await app.inject({ method: "POST", url: `/api/entries/${entry.id}/reveal` });

  const all = await app.inject({ method: "GET", url: "/api/activity" });
  assert.equal(all.statusCode, 200, all.body);
  assert.equal(all.headers["cache-control"], "no-store");
  assert.equal(all.body.includes("hunter2"), false);
  const { lines, more, timeZone } = all.json<ActivityResponse>();
  assert.equal(timeZone, "America/New_York");
  assert.equal(more, false);
  const named = { id: entry.id, name: "Bank" };
  assert.deepEqual(lines, [
    { id: 6, at: "2026-12-01T17:01:00.000Z", entry: named, event: { type: "revealed" } },
    { id: 5, at: "2026-12-01T17:01:00.000Z", entry: named, event: { type: "turnedOff", by: "owner" } },
    { id: 4, at: "2026-12-01T17:01:00.000Z", entry: named, event: { type: "refused", action: "reveal" } },
    { id: 3, at: "2026-12-01T17:00:00.000Z", entry: named, event: { type: "turnedOn" } },
    {
      id: 2,
      at: "2026-12-01T17:00:00.000Z",
      entry: named,
      event: {
        type: "scheduleChanged",
        from: { type: "always" },
        to: { type: "weekly", minutes: 480 },
      },
    },
    { id: 1, at: "2026-12-01T17:00:00.000Z", entry: named, event: { type: "added" } },
  ] satisfies ActivityResponse["lines"]);

  const page = await app.inject({ method: "GET", url: "/api/activity?limit=2" });
  assert.deepEqual(
    page.json<ActivityResponse>().lines.map((line) => line.id),
    [6, 5],
  );
  assert.equal(page.json<ActivityResponse>().more, true);
  const older = await app.inject({ method: "GET", url: "/api/activity?limit=4&before=5" });
  assert.deepEqual(
    older.json<ActivityResponse>().lines.map((line) => line.id),
    [4, 3, 2, 1],
  );
  assert.equal(older.json<ActivityResponse>().more, false);

  for (const query of ["limit=0", "limit=501", "limit=ten", "before=0", "before=1.5"]) {
    const bad = await app.inject({ method: "GET", url: `/api/activity?${query}` });
    assert.equal(bad.statusCode, 400, query);
  }
  // The API reads the log and clears it, and never writes a line.
  for (const method of ["POST", "PUT", "PATCH"] as const) {
    const write = await app.inject({ method, url: "/api/activity" });
    assert.equal(write.statusCode, 404, method);
  }
  assert.equal((await app.inject({ method: "GET", url: "/api/activity" })).json().lines.length, 6);
});

test("clearing the activity log removes every line, at any time", async () => {
  // Tuesday noon: inside the block, with a lock that is in force.
  const entry = await createOn("Bank", "hunter2", { type: "delay", minutes: 90 }, {
    type: "weekly",
    blocks: [{ days: [2], start: "09:00", end: "17:00" }],
  });
  const blocked = await app.inject({ method: "POST", url: `/api/entries/${entry.id}/reveal` });
  assert.equal(blocked.statusCode, 423);
  const before = await app.inject({ method: "GET", url: "/api/activity" });
  assert.equal(before.json<ActivityResponse>().lines.length, 5);

  const cleared = await app.inject({ method: "DELETE", url: "/api/activity" });
  assert.equal(cleared.statusCode, 204, cleared.body);
  assert.equal(cleared.body, "");
  const after = await app.inject({ method: "GET", url: "/api/activity" });
  assert.deepEqual(after.json<ActivityResponse>(), {
    lines: [],
    more: false,
    timeZone: "America/New_York",
  });

  // The entry is as it was: still on, blocked and locked. What happens next
  // is logged, with ids that count on from the lines that went.
  const list = await app.inject({ method: "GET", url: "/api/entries" });
  assert.deepEqual(list.json<ListEntriesResponse>().entries, [entry]);
  await app.inject({ method: "POST", url: `/api/entries/${entry.id}/reveal` });
  const next = await app.inject({ method: "GET", url: "/api/activity" });
  assert.deepEqual(next.json<ActivityResponse>().lines, [
    {
      id: 6,
      at: "2026-12-01T17:00:00.000Z",
      entry: { id: entry.id, name: "Bank" },
      event: { type: "refused", action: "reveal" },
    },
  ]);

  // Only the whole log is cleared: a line has no address of its own.
  const one = await app.inject({ method: "DELETE", url: "/api/activity/6" });
  assert.equal(one.statusCode, 404);
  // A request from another site's page is refused, as every request is.
  const foreign = await app.inject({
    method: "DELETE",
    url: "/api/activity",
    headers: { origin: "https://example.com" },
  });
  assert.equal(foreign.statusCode, 403);
  assert.equal((await app.inject({ method: "GET", url: "/api/activity" })).json().lines.length, 1);
});

test("a backup is sent as a file to save, and restored from the file's text", async () => {
  const bank = await createOn("Bank", "hunter2", { type: "delay", minutes: 90 });
  await createEntry("Notes", "second text");

  const made = await app.inject({ method: "POST", url: "/api/backup" });
  assert.equal(made.statusCode, 200, made.body);
  assert.equal(
    made.headers["content-disposition"],
    'attachment; filename="coldbox-backup-2026-12-01-1200.coldbox"',
  );
  assert.equal(made.headers["content-type"], "application/json; charset=utf-8");
  assert.equal(made.headers["cache-control"], "no-store");
  assert.equal(made.body.includes("hunter2"), false);
  // Making one is logged, so it is not something a link or a prefetch can do.
  assert.equal((await app.inject({ method: "GET", url: "/api/backup" })).statusCode, 404);

  const send = (url: string, payload: string, type = "text/plain") =>
    app.inject({ method: "POST", url, payload, headers: { "content-type": type } });

  const checked = await send("/api/restore/check", made.body);
  assert.equal(checked.statusCode, 200, checked.body);
  assert.deepEqual(checked.json<RestoreCheckResponse>(), {
    madeAt: "2026-12-01T17:00:00.000Z",
    incoming: 2,
    on: 1,
    unreadable: 0,
    timeZone: "America/New_York",
  });
  const listed = async () =>
    (await app.inject({ method: "GET", url: "/api/entries" })).json<ListEntriesResponse>().entries;
  assert.equal((await listed()).length, 2);

  clock += MINUTE;
  const restored = await send("/api/restore", made.body);
  assert.equal(restored.statusCode, 200, restored.body);
  assert.deepEqual(restored.json<RestoreResponse>(), { added: 2, on: 1, unreadable: 0 });
  assert.equal(restored.body.includes("hunter2"), false);

  const entries = await listed();
  assert.deepEqual(
    entries.map((entry) => [entry.name, entry.lock.type, entry.status.on, entry.id === bank.id]),
    [
      ["Bank", "delay", true, true],
      ["Bank", "delay", true, false],
      ["Notes", "none", false, false],
      ["Notes", "none", false, false],
    ],
  );
  // The entry that was here is still blocked, and so is the copy of it that
  // came in on. The entry that was off came in off.
  const here = await app.inject({ method: "POST", url: `/api/entries/${bank.id}/reveal` });
  assert.equal(here.statusCode, 423);
  const copy = await app.inject({ method: "POST", url: `/api/entries/${entries[1]!.id}/reveal` });
  assert.equal(copy.statusCode, 423);
  assert.equal(copy.body.includes("hunter2"), false);
  const notes = entries.filter((entry) => entry.name === "Notes");
  for (const { id } of notes) {
    const shown = await app.inject({ method: "POST", url: `/api/entries/${id}/reveal` });
    assert.equal(shown.json<RevealedEntry>().text, "second text");
  }

  const log = await app.inject({ method: "GET", url: "/api/activity?limit=9" });
  assert.deepEqual(
    log.json<ActivityResponse>().lines.map((line) => [line.entry?.name, line.event]),
    [
      ["Notes", { type: "revealed" }],
      ["Notes", { type: "revealed" }],
      ["Bank", { type: "refused", action: "reveal" }],
      ["Bank", { type: "refused", action: "reveal" }],
      ["Notes", { type: "added", restored: true }],
      ["Bank", { type: "turnedOn" }],
      ["Bank", { type: "added", restored: true }],
      [undefined, { type: "restored", added: 2, unreadable: 0 }],
      [undefined, { type: "backedUp", entries: 2 }],
    ],
  );
});

test("only a backup file's text is restored, and it may be larger than other requests", async () => {
  await createEntry("Bank", "hunter2");
  const { body: file } = await app.inject({ method: "POST", url: "/api/backup" });
  const notABackup = { error: "This file is not a Coldbox backup." };

  for (const url of ["/api/restore/check", "/api/restore"]) {
    const send = (payload: string | undefined, type = "text/plain") =>
      app.inject({ method: "POST", url, payload, headers: { "content-type": type } });

    const words = await send("hunter2");
    assert.equal(words.statusCode, 400, url);
    assert.deepEqual(words.json(), notABackup, url);
    // The file itself is the body, not JSON that holds it.
    const asJson = await send(file, "application/json");
    assert.equal(asJson.statusCode, 400, url);
    assert.deepEqual(asJson.json(), notABackup, url);
    const empty = await app.inject({ method: "POST", url });
    assert.equal(empty.statusCode, 400, url);
    assert.deepEqual(empty.json(), notABackup, url);
    const newer = await send(file.replace('"version":1', '"version":2'));
    assert.equal(newer.statusCode, 400, url);
    assert.match(newer.json<ErrorResponse>().error, /newer version of Coldbox/, url);

    const fromElsewhere = await app.inject({
      method: "POST",
      url,
      payload: file,
      headers: { "content-type": "text/plain", origin: "https://evil.example" },
    });
    assert.equal(fromElsewhere.statusCode, 403, url);

    // Past the size other requests may have, and up to a backup's own.
    const padded = await send(file + " ".repeat(2 * 1024 * 1024));
    assert.equal(padded.statusCode, 200, `${url} ${padded.body.slice(0, 200)}`);
    const tooLarge = await send(" ".repeat(BACKUP_MAX_BYTES + 1));
    assert.equal(tooLarge.statusCode, 413, url);
  }
  // Only the padded file was restored, once.
  assert.equal(db.prepare("SELECT count(*) AS n FROM entries").get()?.n, 2);
});
