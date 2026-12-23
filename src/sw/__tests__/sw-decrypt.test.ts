/**
 * The Service Worker's decrypt handler refuses altered content (AC-418), run
 * outside a Service Worker lifecycle. What the user is told about content that
 * cannot be delivered (AC-436): `src/ui/detail/__tests__/attachmentLists.test.tsx`;
 * delivery in a browser (AC-416): `e2e/attachment-upload.spec.ts`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { handleEncryptedStorageRequest } = await import('@/sw/decryptHandler');

// ---------------------------------------------------------------------------
// Test crypto helpers — local to this file, NOT the production
// `clientEncryption` module. The point is to encrypt synthetic
// plaintexts with the same AES-GCM convention the SW must decrypt
// (12-byte nonce prefixed; 16-byte auth tag appended by WebCrypto).
// Co-locating the helpers makes the test's contract self-evident:
// ciphertext format = nonce(12) || ct || tag(16). If the SW deviates,
// these tests fail.
// ---------------------------------------------------------------------------

const NONCE_BYTES = 12;
const DEK_BYTES = 32;

async function importDek(rawDek: Uint8Array): Promise<CryptoKey> {
  // Copy into a fresh ArrayBuffer-backed view so the SubtleCrypto type
  // signatures (which refuse SharedArrayBuffer-backed views since TS
  // 5.x) accept it. The runtime semantics are identical.
  const buf = new Uint8Array(rawDek.byteLength);
  buf.set(rawDek);
  return crypto.subtle.importKey('raw', buf, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function encryptForTest(plaintext: Uint8Array, rawDek: Uint8Array): Promise<Uint8Array> {
  const key = await importDek(rawDek);
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  // Ensure ArrayBuffer-backed buffers — see importDek note.
  const nonceBuf = new Uint8Array(nonce.byteLength);
  nonceBuf.set(nonce);
  const ptBuf = new Uint8Array(plaintext.byteLength);
  ptBuf.set(plaintext);
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonceBuf }, key, ptBuf),
  );
  const out = new Uint8Array(NONCE_BYTES + ct.byteLength);
  out.set(nonceBuf, 0);
  out.set(ct, NONCE_BYTES);
  return out;
}

function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.byteLength; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

// ---------------------------------------------------------------------------
// Fetch mock — installed on the global so the SW handler reads through
// it. The handler issues two outbound requests per intercept (the
// download-url JSON GET, then the ciphertext GET); the mock returns
// per-URL configurable responses.
// ---------------------------------------------------------------------------

interface FetchPlan {
  downloadUrl?: () => Response | Promise<Response>;
  ciphertext?: () => Response | Promise<Response>;
}

const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function installFetchPlan(plan: FetchPlan): void {
  fetchMock.mockImplementation(async (input) => {
    const url = typeof input === 'string' ? input : ((input as Request).url ?? String(input));
    if (url.includes('/api/projects/') && url.includes('/download-url')) {
      if (!plan.downloadUrl) throw new Error(`unexpected download-url fetch: ${url}`);
      return plan.downloadUrl();
    }
    if (url.startsWith('https://storage.example/')) {
      if (!plan.ciphertext) throw new Error(`unexpected ciphertext fetch: ${url}`);
      return plan.ciphertext();
    }
    throw new Error(`unmocked fetch: ${url}`);
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

// Vitest's jsdom env keeps Node's `Request` global (undici), which
// requires an absolute URL — `window.location.href` is not consulted
// for relative-URL parsing the way a real Service Worker context
// would. Anchoring against the jsdom default origin keeps the test
// exercising the path-parsing contract the SW handler enforces.
const SYNTHETIC_ORIGIN = 'http://localhost';

function syntheticRequest(projectId: string, attachmentId: string, variant: string): Request {
  return new Request(
    `${SYNTHETIC_ORIGIN}/encrypted-storage/${projectId}/${attachmentId}.${variant}`,
  );
}

// jsdom's `TextEncoder` returns a `Uint8Array` from the JSDOM realm;
// `Response#arrayBuffer()` (Node's undici) returns one from the Node
// realm. Vitest's `toEqual` distinguishes typed-array realms, so an
// otherwise byte-identical pair fails deep equality. Re-wrap through
// the test-realm constructor before encoding so plaintext and the
// SW handler's response output share a prototype.
function utf8(s: string): Uint8Array {
  const encoded = new TextEncoder().encode(s);
  const realm = new Uint8Array(encoded.byteLength);
  realm.set(encoded);
  return realm;
}

describe('decrypt handler', () => {
  it.each([
    ['missing', undefined],
    ['unknown', 3],
  ])(
    'returns a non-2xx Response when the format version is %s — the body is never read as ciphertext (AC-418)',
    async (_label, wrappedDekVersion) => {
      const dek = crypto.getRandomValues(new Uint8Array(DEK_BYTES));
      const ciphertext = await encryptForTest(utf8('x'), dek);
      installFetchPlan({
        downloadUrl: () =>
          jsonResponse({
            url: 'https://storage.example/cipher-original',
            expiresAt: '2026-04-30T12:00:00Z',
            wrappedDekVersion,
            dekMaterial: toBase64(dek),
          }),
        ciphertext: () => new Response(ciphertext.slice() as BlobPart),
      });

      const response = await handleEncryptedStorageRequest(
        syntheticRequest('p-42', 'att-1', 'original'),
      );
      expect(response.ok).toBe(false);
    },
  );

  it('returns a non-2xx Response when the AES-GCM auth tag verification fails (tampered ciphertext, AC-418)', async () => {
    // Cryptographic-integrity failure on the read path: the underlying
    // bytes returned a 200 from storage but they no longer match the
    // committed bytes. Per AC-418 and ADR-0024's two integrity layers,
    // the AES-GCM tag is the catch — the
    // SW must surface this as a fetch failure, not silently serve
    // garbled bytes (browser would then render a broken image / corrupt
    // PDF and confuse the user about which layer failed).
    const dek = crypto.getRandomValues(new Uint8Array(DEK_BYTES));
    const plaintext = new TextEncoder().encode('original-bytes');
    const ciphertext = await encryptForTest(plaintext, dek);
    // Tamper with a byte inside the ciphertext region (not the nonce
    // prefix and not the tag) — AES-GCM detects any mutation.
    const tampered = ciphertext.slice();
    tampered[NONCE_BYTES + 1] ^= 0xff;

    installFetchPlan({
      downloadUrl: () =>
        jsonResponse({
          url: 'https://storage.example/c',
          expiresAt: '2026-04-30T12:00:00Z',
          wrappedDekVersion: 1,
          dekMaterial: toBase64(dek),
        }),
      ciphertext: () => new Response(tampered.slice() as BlobPart),
    });

    const response = await handleEncryptedStorageRequest(
      syntheticRequest('p-42', 'att-1', 'original'),
    );

    expect(response.ok).toBe(false);
  });
});
