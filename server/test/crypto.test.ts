import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { DecryptionError, decryptText, encryptText, NONCE_BYTES, TAG_BYTES } from "../src/crypto.ts";

const key = randomBytes(32);
const aad = Buffer.from("coldbox/entry/v1/abc");

test("round-trips text, including multi-line and non-ASCII text", () => {
  for (const text of ["hunter2", "line one\nline two\n", "  spaces  ", "pässwörd 🔑"]) {
    const sealed = encryptText(key, text, aad);
    assert.equal(sealed.nonce.length, NONCE_BYTES);
    assert.equal(sealed.tag.length, TAG_BYTES);
    assert.equal(decryptText(key, sealed, aad), text);
  }
});

test("uses a fresh nonce for every encryption", () => {
  const a = encryptText(key, "same text", aad);
  const b = encryptText(key, "same text", aad);
  assert.notDeepEqual(a.nonce, b.nonce);
  assert.notDeepEqual(a.ciphertext, b.ciphertext);
});

test("refuses a wrong key, different associated data, or any altered byte", () => {
  const sealed = encryptText(key, "secret", aad);
  const flip = (bytes: Uint8Array) => {
    const copy = Uint8Array.from(bytes);
    copy[0]! ^= 1;
    return copy;
  };

  const attempts: [string, () => string][] = [
    ["wrong key", () => decryptText(randomBytes(32), sealed, aad)],
    ["other aad", () => decryptText(key, sealed, Buffer.from("coldbox/entry/v1/xyz"))],
    ["altered nonce", () => decryptText(key, { ...sealed, nonce: flip(sealed.nonce) }, aad)],
    ["altered ciphertext", () => decryptText(key, { ...sealed, ciphertext: flip(sealed.ciphertext) }, aad)],
    ["altered tag", () => decryptText(key, { ...sealed, tag: flip(sealed.tag) }, aad)],
    ["truncated tag", () => decryptText(key, { ...sealed, tag: sealed.tag.subarray(0, 8) }, aad)],
  ];
  for (const [label, attempt] of attempts) {
    assert.throws(attempt, DecryptionError, label);
  }
});
