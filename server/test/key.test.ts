import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { KEY_BYTES, KEY_FILE_NAME, loadOrCreateKey } from "../src/key.ts";

let dataDir: string;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "coldbox-key-"));
});

afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

test("first run generates a 256-bit key readable only by its owner", async () => {
  const result = await loadOrCreateKey(dataDir);

  assert.equal(result.created, true);
  assert.equal(result.key.length, KEY_BYTES);
  assert.equal(result.path, path.join(dataDir, KEY_FILE_NAME));
  assert.deepEqual(await readFile(result.path), result.key);
  assert.equal((await stat(result.path)).mode & 0o777, 0o600);
  // The temporary file used while writing is cleaned up.
  assert.deepEqual(await readdir(dataDir), [KEY_FILE_NAME]);
});

test("later runs load the same key instead of creating a new one", async () => {
  const first = await loadOrCreateKey(dataDir);
  const second = await loadOrCreateKey(dataDir);

  assert.equal(second.created, false);
  assert.deepEqual(second.key, first.key);
});

test("simultaneous first runs agree on a single key", async () => {
  const results = await Promise.all(
    Array.from({ length: 10 }, () => loadOrCreateKey(dataDir)),
  );

  assert.equal(results.filter((r) => r.created).length, 1);
  const onDisk = await readFile(path.join(dataDir, KEY_FILE_NAME));
  for (const r of results) assert.deepEqual(r.key, onDisk);
  assert.deepEqual(await readdir(dataDir), [KEY_FILE_NAME]);
});

test("creates the data directory if it does not exist", async () => {
  const nested = path.join(dataDir, "not", "yet");
  const result = await loadOrCreateKey(nested);

  assert.equal(result.created, true);
  assert.deepEqual(await readdir(nested), [KEY_FILE_NAME]);
});

for (const size of [0, 16, 33]) {
  test(`refuses a ${size}-byte key file and leaves it untouched`, async () => {
    const keyPath = path.join(dataDir, KEY_FILE_NAME);
    const damaged = Buffer.alloc(size, 7);
    await writeFile(keyPath, damaged);

    await assert.rejects(loadOrCreateKey(dataDir), /Refusing to start/);
    assert.deepEqual(await readFile(keyPath), damaged);
  });
}
