/**
 * Server-side AES-256-GCM envelope for rendered invoice PDF bytes.
 *
 * Mirrors `src/domain/clientEncryption.ts` exactly on the wire shape
 * (`nonce(12) || ct || tag(16)`) so a future operator-side tool can
 * decrypt either an attachment ciphertext or an invoice ciphertext
 * with the same primitives. The browser uses WebCrypto; the server
 * uses Node `node:crypto` — both produce byte-identical AES-256-GCM
 * envelopes.
 *
 * Why duplicate the helper instead of re-using
 * `clientEncryption.encryptBlob`: the client helper depends on
 * `globalThis.crypto.subtle`, which is present on Node ≥ 19 but lives
 * behind an async API that returns Promises. The server path runs
 * inside a DB transaction (`mutate()`'s `run` callback) so a sync
 * `createCipheriv` keeps the call ergonomic and side-steps the extra
 * microtask hop. The output is byte-equivalent.
 *
 * DEK provenance: `node:crypto.randomBytes` is the W3C-mandated CSPRNG
 * surface on Node — the OS entropy pool feed, same source as
 * `crypto.getRandomValues` in browsers. One DEK per render, single-use
 * (ADR-0024 §DEK provenance).
 */

import crypto from 'node:crypto';

const AES_ALGORITHM = 'aes-256-gcm' as const;
const NONCE_BYTES = 12;
const DEK_BYTES = 32;
const TAG_BYTES = 16;

export interface EncryptedInvoicePayload {
  ciphertext: Uint8Array;
  dek: Uint8Array;
}

/**
 * Encrypt `plaintext` under a freshly-generated 32-byte DEK with
 * AES-256-GCM. Returns the wire-format ciphertext (`nonce || ct ||
 * tag`) AND the DEK — the caller is responsible for wrapping the DEK
 * before persistence (the unwrapped DEK MUST NOT touch the DB).
 */
export function encryptInvoicePayload(plaintext: Uint8Array): EncryptedInvoicePayload {
  const dek = crypto.randomBytes(DEK_BYTES);
  const nonce = crypto.randomBytes(NONCE_BYTES);
  const cipher = crypto.createCipheriv(AES_ALGORITHM, dek, nonce);
  const ctBody = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const out = new Uint8Array(NONCE_BYTES + ctBody.byteLength + TAG_BYTES);
  out.set(nonce, 0);
  out.set(ctBody, NONCE_BYTES);
  out.set(authTag, NONCE_BYTES + ctBody.byteLength);
  return { ciphertext: out, dek: new Uint8Array(dek) };
}

/** Decrypted at a time by `decryptInPlace`. */
const DECRYPT_CHUNK_BYTES = 64 * 1024;

/**
 * Decrypt a payload `nonce || ct || tag` under `dek`. The plaintext replaces
 * the ciphertext in `payload`, and the result is a view of it: an export has
 * no memory for a second copy of a video (#1531). On an error `payload` holds
 * unverified bytes, not to be used.
 */
export function decryptInPlace(payload: Uint8Array, dek: Uint8Array): Uint8Array {
  if (payload.byteLength <= NONCE_BYTES + TAG_BYTES) {
    throw new Error('decryptInPlace: ciphertext shorter than nonce + tag');
  }
  if (dek.byteLength !== DEK_BYTES) {
    throw new Error(`decryptInPlace: DEK must be ${DEK_BYTES} bytes`);
  }
  const nonce = payload.subarray(0, NONCE_BYTES);
  const tag = payload.subarray(payload.byteLength - TAG_BYTES);
  const body = payload.subarray(NONCE_BYTES, payload.byteLength - TAG_BYTES);
  const decipher = crypto.createDecipheriv(AES_ALGORITHM, dek, nonce);
  decipher.setAuthTag(tag);
  for (let at = 0; at < body.length; at += DECRYPT_CHUNK_BYTES) {
    body.set(decipher.update(body.subarray(at, at + DECRYPT_CHUNK_BYTES)), at);
  }
  // Throws if the tag does not match. GCM leaves no bytes for it to return.
  decipher.final();
  return body;
}
