import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const ALGORITHM = "aes-256-gcm";
/** GCM's standard 96-bit nonce. Every encryption draws a fresh random one. */
export const NONCE_BYTES = 12;
export const TAG_BYTES = 16;

/** The three stored parts of an encrypted text. */
export interface Sealed {
  nonce: Uint8Array;
  ciphertext: Uint8Array;
  tag: Uint8Array;
}

/** Thrown when stored data fails authentication or cannot be decrypted. */
export class DecryptionError extends Error {
  constructor(options?: ErrorOptions) {
    super(
      "The entry could not be decrypted. Either the key file does not match " +
        "the database, or the entry was changed outside Coldbox.",
      options,
    );
    this.name = "DecryptionError";
  }
}

/**
 * Encrypts `plaintext` under `key` with AES-256-GCM. `aad` is authenticated
 * but not encrypted: decryption fails unless it is given the same bytes.
 */
export function encryptText(key: Uint8Array, plaintext: string, aad: Uint8Array): Sealed {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return { nonce, ciphertext, tag: cipher.getAuthTag() };
}

/** Reverses `encryptText`. Throws `DecryptionError` if anything was altered. */
export function decryptText(key: Uint8Array, sealed: Sealed, aad: Uint8Array): string {
  try {
    const decipher = createDecipheriv(ALGORITHM, key, sealed.nonce, {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(aad);
    decipher.setAuthTag(sealed.tag);
    return Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]).toString(
      "utf8",
    );
  } catch (err) {
    throw new DecryptionError({ cause: err });
  }
}
