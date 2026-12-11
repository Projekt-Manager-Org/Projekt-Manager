/**
 * Object body format (ADR-0024 § Self-describing objects, § Envelope
 * format version): version 2 carries the wrapped envelope in a
 * length-prefixed body header, version 1 carries it in object metadata.
 * Every reader and writer goes through this one builder and parser.
 */

import { describe, it, expect } from 'vitest';
import {
  buildObjectHeader,
  parseObjectBody,
  ciphertextOf,
  storedObjectSize,
  ObjectBodyError,
} from '../objectBody.js';
import { GCM_OVERHEAD_BYTES } from '../clientEncryption.js';

const MAGIC = new TextEncoder().encode('age-encryption.org/v1\n');
/** The envelope bound ADR-0024 § Self-describing objects fixes. */
const MAX_ENVELOPE_BYTES = 8 * 1024;

function envelopeOf(length: number): Uint8Array {
  const envelope = new Uint8Array(length).fill(0x61);
  envelope.set(MAGIC, 0);
  return envelope;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

/** u32 big-endian length prefix, written by hand so the test does not trust the builder. */
function prefix(length: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, length, false);
  return out;
}

describe('object body format', () => {
  it('AC-439: a version-2 body yields back the envelope and ciphertext it was built from', () => {
    const envelope = envelopeOf(1691);
    const ciphertext = new Uint8Array([1, 2, 3, 4, 5]);
    const header = buildObjectHeader(envelope);

    expect(header).toEqual(concat(prefix(1691), envelope));
    const parsed = parseObjectBody(concat(header, ciphertext));
    expect(parsed.header).toEqual(header);
    expect(parsed.envelope).toEqual(envelope);
    expect(parsed.ciphertext).toEqual(ciphertext);
  });

  it('AC-402: the stored size of an object is its header plus the encrypted plaintext', () => {
    expect(storedObjectSize(1695, 1000)).toBe(1695 + 1000 + GCM_OVERHEAD_BYTES);
  });

  it('AC-439: an envelope of exactly the maximum length parses', () => {
    const envelope = envelopeOf(MAX_ENVELOPE_BYTES);
    expect(parseObjectBody(concat(prefix(MAX_ENVELOPE_BYTES), envelope)).envelope).toEqual(
      envelope,
    );
  });

  describe('AC-418: a malformed version-2 body is refused, never read as ciphertext', () => {
    const ciphertext = new Uint8Array([9, 9, 9]);

    it.each([
      ['shorter than the length prefix', new Uint8Array([0, 0, 1])],
      ['a zero-length envelope', concat(prefix(0), ciphertext)],
      [
        'an envelope over the maximum',
        concat(prefix(MAX_ENVELOPE_BYTES + 1), envelopeOf(MAX_ENVELOPE_BYTES + 1)),
      ],
      ['a length past the end of the body', concat(prefix(500), envelopeOf(100))],
      [
        'an envelope without the age header line',
        concat(prefix(30), new Uint8Array(30), ciphertext),
      ],
    ])('%s', (_name, body) => {
      expect(() => parseObjectBody(body)).toThrow(ObjectBodyError);
    });
  });

  describe('ciphertext by format version', () => {
    it('AC-416: a version-1 body is the ciphertext itself', () => {
      const body = new Uint8Array([7, 7, 7]);
      expect(ciphertextOf(body, 1)).toEqual(body);
    });

    it('AC-416: a version-2 body yields the ciphertext after its header', () => {
      const ciphertext = new Uint8Array([4, 5, 6]);
      const body = concat(buildObjectHeader(envelopeOf(300)), ciphertext);
      expect(ciphertextOf(body, 2)).toEqual(ciphertext);
    });

    // A well-formed version-2 body: defaulting an unknown version to
    // either known format would return without throwing.
    it.each([0, 3, Number.NaN, undefined])(
      'AC-418: a missing or unknown version %s is refused, never defaulted',
      (version) => {
        const body = concat(buildObjectHeader(envelopeOf(300)), new Uint8Array([1, 2, 3]));
        expect(() => ciphertextOf(body, version)).toThrow(ObjectBodyError);
      },
    );
  });
});
