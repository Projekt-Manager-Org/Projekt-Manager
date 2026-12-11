/**
 * Object body format (ADR-0024 § Self-describing objects, § Envelope
 * format version). The one builder and parser every reader and writer
 * goes through, browser and server alike.
 *
 * Version 2 — the envelope travels in the body:
 *
 *   u32 BE envelope length || age envelope || nonce(12) || ct || tag(16)
 *
 * The length is > 0, at most `MAX_OBJECT_ENVELOPE_BYTES`, and within the
 * body; the envelope starts with the age header line. Version 1 — the
 * envelope travels in object metadata; the body is the ciphertext alone.
 *
 * Neither the header nor the metadata is integrity-protected: a forged
 * header yields an envelope `age` cannot open, or a DEK that fails the
 * AES-GCM tag (ADR-0024 § Threat model).
 */

import { GCM_OVERHEAD_BYTES } from './clientEncryption.js';
import { isKnownWrappedDekVersion } from './attachments.js';

/** Bytes of the big-endian envelope length that opens a version-2 body. */
export const OBJECT_LENGTH_PREFIX_BYTES = 4;

/**
 * Upper bound on an envelope. A post-quantum envelope for one 32-byte
 * DEK is ~1.7 KB; the bound only stops a corrupt prefix from being read
 * as a length.
 */
export const MAX_OBJECT_ENVELOPE_BYTES = 8 * 1024;

/** The line every age envelope opens with. */
export const AGE_HEADER = 'age-encryption.org/v1\n';

const AGE_HEADER_LINE = new TextEncoder().encode(AGE_HEADER);

/** A body that is not a well-formed object of its format version. */
export class ObjectBodyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ObjectBodyError';
  }
}

export interface ParsedObjectBody {
  /** Length prefix and envelope: the bytes `complete` compares. */
  header: Uint8Array;
  envelope: Uint8Array;
  /** `nonce || ct || tag`. */
  ciphertext: Uint8Array;
}

function startsWithAgeHeader(envelope: Uint8Array): boolean {
  if (envelope.byteLength < AGE_HEADER_LINE.byteLength) return false;
  return AGE_HEADER_LINE.every((byte, i) => envelope[i] === byte);
}

function assertEnvelope(envelope: Uint8Array): void {
  if (envelope.byteLength === 0 || envelope.byteLength > MAX_OBJECT_ENVELOPE_BYTES) {
    throw new ObjectBodyError(
      `envelope length ${envelope.byteLength} outside 1..${MAX_OBJECT_ENVELOPE_BYTES}`,
    );
  }
  if (!startsWithAgeHeader(envelope)) {
    throw new ObjectBodyError('envelope does not start with the age header line');
  }
}

/** The version-2 header for `envelope`: its length prefix, then the envelope. */
export function buildObjectHeader(envelope: Uint8Array): Uint8Array {
  assertEnvelope(envelope);
  const header = new Uint8Array(OBJECT_LENGTH_PREFIX_BYTES + envelope.byteLength);
  new DataView(header.buffer).setUint32(0, envelope.byteLength, false);
  header.set(envelope, OBJECT_LENGTH_PREFIX_BYTES);
  return header;
}

/** Split a version-2 body into header, envelope and ciphertext; throws `ObjectBodyError` if malformed. */
export function parseObjectBody(body: Uint8Array): ParsedObjectBody {
  if (body.byteLength < OBJECT_LENGTH_PREFIX_BYTES) {
    throw new ObjectBodyError('body shorter than the envelope length prefix');
  }
  const length = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0, false);
  if (length === 0 || length > MAX_OBJECT_ENVELOPE_BYTES) {
    throw new ObjectBodyError(`envelope length ${length} outside 1..${MAX_OBJECT_ENVELOPE_BYTES}`);
  }
  const headerLength = OBJECT_LENGTH_PREFIX_BYTES + length;
  if (headerLength > body.byteLength) {
    throw new ObjectBodyError(`envelope length ${length} runs past the end of the body`);
  }
  const envelope = body.subarray(OBJECT_LENGTH_PREFIX_BYTES, headerLength);
  assertEnvelope(envelope);
  return {
    header: body.subarray(0, headerLength),
    envelope,
    ciphertext: body.subarray(headerLength),
  };
}

/**
 * The ciphertext of a body stored in format `version`. A missing or
 * unknown version is refused, never defaulted (ADR-0024 § Envelope
 * format version).
 */
export function ciphertextOf(body: Uint8Array, version: number | undefined): Uint8Array {
  if (version === undefined || !isKnownWrappedDekVersion(version)) {
    throw new ObjectBodyError(`unknown envelope format version ${String(version)}`);
  }
  return version === 1 ? body : parseObjectBody(body).ciphertext;
}

/** Size of a version-2 object: its header plus the AES-GCM output for `plaintextSize` bytes. */
export function storedObjectSize(headerLength: number, plaintextSize: number): number {
  return headerLength + plaintextSize + GCM_OVERHEAD_BYTES;
}

/**
 * Decode a header answered by `init` (base64) and check it is exactly
 * one well-formed header, so a body is never built around a bad one.
 */
export function decodeObjectHeader(base64: string): Uint8Array {
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    throw new ObjectBodyError('object header is not valid base64');
  }
  const header = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  if (parseObjectBody(header).header.byteLength !== header.byteLength) {
    throw new ObjectBodyError('object header carries trailing bytes');
  }
  return header;
}
