import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import type { FastifyInstance } from "fastify";
import type { EntrySummary, ListEntriesResponse, RevealedEntry } from "@coldbox/shared";
import { buildApp } from "../src/app.ts";
import { openDatabase } from "../src/db.ts";
import { EntryStore } from "../src/entries.ts";
import { useTempDataDir } from "./helpers.ts";

const dataDir = useTempDataDir("coldbox-api-");
let db: DatabaseSync;
let app: FastifyInstance;

beforeEach(async () => {
  db = openDatabase(dataDir.path);
  app = await buildApp({ entries: new EntryStore(db, randomBytes(32)) });
});

afterEach(async () => {
  await app.close();
  db.close();
});

async function createEntry(name: string, text: string): Promise<EntrySummary> {
  const res = await app.inject({ method: "POST", url: "/api/entries", payload: { name, text } });
  assert.equal(res.statusCode, 201, res.body);
  return res.json<EntrySummary>();
}

test("an entry goes through add, list, reveal, edit, rename and delete", async () => {
  const created = await createEntry("Bank", "hunter2");
  assert.equal(created.name, "Bank");
  assert.equal("text" in created, false);

  const list = await app.inject({ method: "GET", url: "/api/entries" });
  assert.deepEqual(list.json<ListEntriesResponse>(), { entries: [created] });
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
