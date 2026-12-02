import { randomBytes } from "node:crypto";
import { link, mkdir, open, readFile, unlink } from "node:fs/promises";
import path from "node:path";

/** AES-256 takes a 256-bit key. */
export const KEY_BYTES = 32;
export const KEY_FILE_NAME = "coldbox.key";

export interface StoredKey {
  key: Buffer;
  /** Absolute path of the key file. */
  path: string;
  /** True when this call generated the key; false when it was already on disk. */
  created: boolean;
}

export interface LoadKeyOptions {
  /**
   * Whether a missing key file may be generated. Pass false when data
   * encrypted under the key exists: a new key could not decrypt it, so a
   * missing key file then throws `MissingKeyError`. Defaults to true.
   */
  allowCreate?: boolean;
}

/** Thrown when the key file is missing and `allowCreate` is false. */
export class MissingKeyError extends Error {
  readonly path: string;

  constructor(keyPath: string) {
    super(`The key file ${keyPath} is missing.`);
    this.name = "MissingKeyError";
    this.path = keyPath;
  }
}

/**
 * Returns the encryption key kept in `dataDir`, generating it on first run.
 *
 * An existing key file is never replaced. If it cannot be read or has the
 * wrong length, this throws instead of generating a new key, because a new
 * key could not decrypt anything saved under the old one.
 */
export async function loadOrCreateKey(
  dataDir: string,
  { allowCreate = true }: LoadKeyOptions = {},
): Promise<StoredKey> {
  const keyPath = path.resolve(dataDir, KEY_FILE_NAME);

  const existing = await readKey(keyPath);
  if (existing) return { key: existing, path: keyPath, created: false };
  if (!allowCreate) throw new MissingKeyError(keyPath);

  const key = randomBytes(KEY_BYTES);
  if (await writeKeyIfAbsent(keyPath, key)) {
    return { key, path: keyPath, created: true };
  }

  // Another process created the key between the read above and the write.
  const winner = await readKey(keyPath);
  if (!winner) throw new Error(`${keyPath} vanished while it was being created`);
  return { key: winner, path: keyPath, created: false };
}

async function readKey(keyPath: string): Promise<Buffer | null> {
  let data: Buffer;
  try {
    data = await readFile(keyPath);
  } catch (err) {
    if (errorCode(err) === "ENOENT") return null;
    throw err;
  }
  if (data.length !== KEY_BYTES) {
    throw new Error(
      `${keyPath} holds ${data.length} bytes instead of ${KEY_BYTES}. ` +
        "Refusing to start rather than replace it, because a new key could not " +
        "decrypt existing entries.",
    );
  }
  return data;
}

/**
 * Writes the key to a temporary file and flushes it to disk, then hard-links
 * it into place. `link` fails if the key file already exists, so a key is
 * never overwritten, and a crash cannot leave a half-written key file behind.
 * Returns false if the key file already existed.
 */
async function writeKeyIfAbsent(keyPath: string, key: Buffer): Promise<boolean> {
  const dir = path.dirname(keyPath);
  await mkdir(dir, { recursive: true });

  const tmpPath = `${keyPath}.${randomBytes(8).toString("hex")}.tmp`;
  const tmp = await open(tmpPath, "wx", 0o600);
  try {
    try {
      await tmp.writeFile(key);
      await tmp.sync();
    } finally {
      await tmp.close();
    }
    await link(tmpPath, keyPath);
  } catch (err) {
    if (errorCode(err) === "EEXIST") return false;
    throw err;
  } finally {
    await unlink(tmpPath);
  }

  // Flush the directory entry too, so the key file survives a power loss.
  const dirHandle = await open(dir, "r");
  try {
    await dirHandle.sync();
  } finally {
    await dirHandle.close();
  }
  return true;
}

function errorCode(err: unknown): string | undefined {
  return err instanceof Error && "code" in err ? String(err.code) : undefined;
}
