import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import type { FastifyInstance } from "fastify";
import type {
  ChallengeResponse,
  EntrySummary,
  ErrorResponse,
  ListEntriesResponse,
  Lock,
  RevealedEntry,
} from "@coldbox/shared";
import { buildApp } from "../src/app.ts";
import { openDatabase } from "../src/db.ts";
import { EntryStore } from "../src/entries.ts";
import { useTempDataDir } from "./helpers.ts";

const dataDir = useTempDataDir("coldbox-api-");
let db: DatabaseSync;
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
  const entries = new EntryStore(db, randomBytes(32), {
    now: () => clock,
    monotonic: () => monotonic,
    timeZone: "America/New_York",
  });
  app = await buildApp({ entries });
});

afterEach(async () => {
  await app.close();
  db.close();
});

async function createEntry(name: string, text: string, lock?: Lock): Promise<EntrySummary> {
  const res = await app.inject({
    method: "POST",
    url: "/api/entries",
    payload: { name, text, ...(lock && { lock }) },
  });
  assert.equal(res.statusCode, 201, res.body);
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
    ["POST", "/api/entries/nope/lock/off", undefined],
    ["POST", "/api/entries/nope/lock/on", undefined],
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
    ["text too long", "POST", { name: "Bank", text: "t".repeat(100_001) }],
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

test("a locked entry refuses reveal, edit and delete with a 423 that says when it unlocks", async () => {
  const lock: Lock = { type: "schedule", windows: [{ days: [2], start: "20:00", end: "22:00" }] };
  const entry = await createEntry("Bank", "hunter2", lock);
  assert.deepEqual(entry.lock, lock);
  assert.equal(entry.status.unlocked, false);

  const expected: ErrorResponse = {
    error: "This entry is locked. The next window opens Tue, Dec 1, 2026, 20:00 EST.",
    unlocksAt: "2026-12-02T01:00:00.000Z",
  };
  const reveal = await app.inject({ method: "POST", url: `/api/entries/${entry.id}/reveal` });
  assert.equal(reveal.statusCode, 423);
  assert.deepEqual(reveal.json(), expected);
  assert.equal(reveal.body.includes("hunter2"), false);

  for (const [method, url, payload] of [
    ["PATCH", `/api/entries/${entry.id}`, { text: "changed" }],
    ["DELETE", `/api/entries/${entry.id}`, undefined],
    ["POST", `/api/entries/${entry.id}/lock/off`, undefined],
    ["PUT", `/api/entries/${entry.id}/lock`, { lock: { type: "none" } }],
  ] as const) {
    const res = await app.inject({ method, url, payload });
    assert.equal(res.statusCode, 423, `${method} ${url}`);
    assert.equal(res.json<ErrorResponse>().unlocksAt, expected.unlocksAt, `${method} ${url}`);
  }

  const renamed = await app.inject({
    method: "PATCH",
    url: `/api/entries/${entry.id}`,
    payload: { name: "Savings" },
  });
  assert.equal(renamed.statusCode, 200);

  // Inside the window the lock can be turned off, and it stays off.
  clock = Date.parse("2026-12-01T21:00-05:00");
  const off = await app.inject({ method: "POST", url: `/api/entries/${entry.id}/lock/off` });
  assert.equal(off.statusCode, 200, off.body);
  assert.equal(off.json<EntrySummary>().status.on, false);
  clock = Date.parse("2026-12-02T12:00-05:00");
  const revealed = await app.inject({ method: "POST", url: `/api/entries/${entry.id}/reveal` });
  assert.equal(revealed.json<RevealedEntry>().text, "hunter2");

  const on = await app.inject({ method: "POST", url: `/api/entries/${entry.id}/lock/on` });
  assert.equal(on.json<EntrySummary>().status.unlocked, false);
});

test("a lock can be tightened while locked, and loosened only while unlocked", async () => {
  const until = (iso: string): Lock => ({ type: "until", until: iso });
  const entry = await createEntry("Bank", "hunter2", until("2026-12-10T14:00:00.000Z"));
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
  assert.equal(removed.json<EntrySummary>().status.unlocked, true);

  // A passed date has nothing to turn back on.
  const passed = await createEntry("Old", "x", until("2026-12-21T14:00:00.000Z"));
  clock = Date.parse("2026-12-22T00:00:00.000Z");
  const on = await app.inject({ method: "POST", url: `/api/entries/${passed.id}/lock/on` });
  assert.equal(on.statusCode, 409);
});

test("rejects malformed or impossible locks with a 400 and changes nothing", async () => {
  const cases: [unknown, RegExp][] = [
    [{ type: "forever" }, /lock type must be/],
    ["schedule", /must be object/],
    [{ type: "schedule", windows: [] }, /at least one window/],
    [{ type: "until", until: "2026-11-01T00:00:00Z" }, /must be in the future/],
  ];
  for (const [lock, message] of cases) {
    const res = await app.inject({
      method: "POST",
      url: "/api/entries",
      payload: { name: "Bank", text: "x", lock },
    });
    assert.equal(res.statusCode, 400, JSON.stringify(lock));
    assert.match(res.json<ErrorResponse>().error, message, JSON.stringify(lock));
  }
  assert.equal(db.prepare("SELECT count(*) AS n FROM entries").get()?.n, 0);

  const { id } = await createEntry("Bank", "x");
  const res = await app.inject({
    method: "PUT",
    url: `/api/entries/${id}/lock`,
    payload: { lock: { type: "schedule", windows: [{ days: [9], start: "09:00", end: "10:00" }] } },
  });
  assert.equal(res.statusCode, 400);
  assert.match(res.json<ErrorResponse>().error, /Window 1 needs at least one day/);
});

test("a random text lock turns off with the words of its current challenge", async () => {
  const entry = await createEntry("Bank", "hunter2", { type: "randomText", words: 5 });
  const url = `/api/entries/${entry.id}`;
  const challenge = () => app.inject({ method: "POST", url: `${url}/lock/challenge` });
  const turnOff = (payload?: object) =>
    app.inject({ method: "POST", url: `${url}/lock/off`, ...(payload && { payload }) });

  const reveal = await app.inject({ method: "POST", url: `${url}/reveal` });
  assert.equal(reveal.statusCode, 423);
  assert.deepEqual(reveal.json(), {
    error: "This entry is locked. Typing 5 random words turns the lock off.",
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

  // Only a random text lock that is on has words to type.
  assert.equal((await challenge()).statusCode, 409);
  const other = await createEntry("Other", "x");
  const noWords = await app.inject({ method: "POST", url: `/api/entries/${other.id}/lock/challenge` });
  assert.equal(noWords.statusCode, 409);

  const tooLong = await turnOff({ answer: "a".repeat(10_001) });
  assert.equal(tooLong.statusCode, 400);
});

test("a delay lock turns off when its wait ends, which moving the system clock does not hasten", async () => {
  const entry = await createEntry("Bank", "hunter2", { type: "delay", minutes: 90 });
  const reveal = () => app.inject({ method: "POST", url: `/api/entries/${entry.id}/reveal` });

  const before = await reveal();
  assert.equal(before.statusCode, 423);
  assert.equal(
    before.json<ErrorResponse>().error,
    "This entry is locked. Asking to turn the lock off starts a wait of 1 hour 30 minutes.",
  );

  const started = await app.inject({ method: "POST", url: `/api/entries/${entry.id}/lock/off` });
  assert.equal(started.statusCode, 200, started.body);
  assert.deepEqual(started.json<EntrySummary>().status, {
    on: true,
    unlocked: false,
    canTurnOff: false,
    canTurnOn: false,
    changesAt: "2026-12-01T18:30:00.000Z",
  });

  clock = Date.parse("2026-12-31T12:00-05:00");
  monotonic += 89 * MINUTE;
  const early = await reveal();
  assert.equal(early.statusCode, 423);
  assert.deepEqual(early.json(), {
    error: "This entry is locked. The wait ends Thu, Dec 31, 2026, 12:01 EST.",
    unlocksAt: "2026-12-31T17:01:00.000Z",
  } satisfies ErrorResponse);

  monotonic += MINUTE;
  const after = await reveal();
  assert.equal(after.statusCode, 200, after.body);
  assert.equal(after.json<RevealedEntry>().text, "hunter2");
});
