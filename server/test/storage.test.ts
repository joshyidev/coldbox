import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdir, unlink } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DATABASE_FILE_NAME } from "../src/db.ts";
import { KEY_FILE_NAME } from "../src/key.ts";
import { openStorage } from "../src/storage.ts";
import { useTempDataDir } from "./helpers.ts";

const dataDir = useTempDataDir("coldbox-storage-");

test("first run creates the database and the key", async () => {
  const storage = await openStorage(dataDir.path);
  storage.db.close();

  assert.equal(storage.key.created, true);
  assert.deepEqual((await readdir(dataDir.path)).sort(), [DATABASE_FILE_NAME, KEY_FILE_NAME]);
});

test("entries survive a restart and decrypt under the same key", async () => {
  const first = await openStorage(dataDir.path);
  const { id } = first.entries.create("Bank", "correct horse battery staple");
  first.db.close();

  const second = await openStorage(dataDir.path);
  try {
    assert.equal(second.key.created, false);
    assert.equal(second.entries.reveal(id)?.text, "correct horse battery staple");
  } finally {
    second.db.close();
  }
});

test("the activity log survives a restart, and a database from before it gets one", async () => {
  const first = await openStorage(dataDir.path);
  const { id } = first.entries.create("Bank", "correct horse battery staple");
  first.entries.reveal(id);
  first.db.close();

  const second = await openStorage(dataDir.path);
  assert.deepEqual(
    second.activity.list().lines.map((line) => line.event.type),
    ["revealed", "added"],
  );
  // The database as it was before the log: the entries and nothing else.
  second.db.exec("DROP TABLE activity");
  second.db.close();

  const third = await openStorage(dataDir.path);
  try {
    assert.deepEqual(third.activity.list(), { lines: [], more: false });
    assert.equal(third.entries.reveal(id)?.text, "correct horse battery staple");
    assert.deepEqual(
      third.activity.list().lines.map((line) => [line.entry?.name, line.event.type]),
      [["Bank", "revealed"]],
    );
    assert.throws(() => third.db.exec("DELETE FROM activity"), /append-only/);
  } finally {
    third.db.close();
  }
});

test("refuses to start when entries exist but the key file is gone", async () => {
  const first = await openStorage(dataDir.path);
  first.entries.create("Bank", "correct horse battery staple");
  first.entries.create("Email", "tr0ub4dor&3");
  first.db.close();
  await unlink(path.join(dataDir.path, KEY_FILE_NAME));

  await assert.rejects(
    openStorage(dataDir.path),
    /holds 2 encrypted entries, but the key file .* is missing\. Refusing to start/,
  );
  // No replacement key was generated.
  assert.deepEqual(await readdir(dataDir.path), [DATABASE_FILE_NAME]);
});

test("generates a new key when the key file is gone but there are no entries", async () => {
  const first = await openStorage(dataDir.path);
  const { id } = first.entries.create("Temporary", "short-lived");
  first.entries.delete(id);
  first.db.close();
  await unlink(path.join(dataDir.path, KEY_FILE_NAME));

  const second = await openStorage(dataDir.path);
  second.db.close();
  assert.equal(second.key.created, true);
});

test("the server process exits with an error when entries have no key", async () => {
  const first = await openStorage(dataDir.path);
  first.entries.create("Bank", "correct horse battery staple");
  first.db.close();
  await unlink(path.join(dataDir.path, KEY_FILE_NAME));

  const entryPoint = fileURLToPath(new URL("../src/index.ts", import.meta.url));
  const child = spawn(process.execPath, [entryPoint], {
    env: { ...process.env, DATA_DIR: dataDir.path, HOST: "127.0.0.1", PORT: "0" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  const exitCode = await new Promise<number | null>((resolve) => child.on("exit", resolve));

  assert.notEqual(exitCode, 0);
  assert.match(stderr, /Refusing to start/);
  assert.deepEqual(await readdir(dataDir.path), [DATABASE_FILE_NAME]);
});

test("the server process exits with an error for a time zone it does not know", async () => {
  const entryPoint = fileURLToPath(new URL("../src/index.ts", import.meta.url));
  const child = spawn(process.execPath, [entryPoint], {
    env: { ...process.env, DATA_DIR: dataDir.path, HOST: "127.0.0.1", PORT: "0", TZ: "Mars/Olympus" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  const exitCode = await new Promise<number | null>((resolve) => child.on("exit", resolve));

  assert.notEqual(exitCode, 0);
  assert.match(stderr, /TZ is set to "Mars\/Olympus", which is not a time zone name/);
  // It stopped before opening storage.
  assert.deepEqual(await readdir(dataDir.path), []);
});
