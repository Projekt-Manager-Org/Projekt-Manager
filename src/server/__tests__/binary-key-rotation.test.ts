/**
 * Binary key rotation — data written under a listed retired key stays
 * readable in the app (AC-517), new wraps use the active key only (AC-400).
 *
 * Two generations of retired data, each an invoice PDF and a photo:
 *
 * - current: format version 2 (envelope in the body header) under the
 *   per-fork post-quantum key from `integration-setup.ts` (key 1);
 * - legacy: format version 1 (envelope in object metadata) under an
 *   X25519 key (key 0) — what the deployment holds from before #1240.
 *
 * Phase 2 "reboots": the tmpfs-equivalent file becomes the keyring
 * {key 2, key 1, key 0}, the env makes post-quantum key 2 active and
 * lists keys 1 and 0 as retired, the boot probe runs on the same
 * env-to-options mapping as `start.ts`, and a second app is built on the
 * same database. Every request below goes to that app.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { ageKeyPair, type AgeKeyPair } from '../../test/ageKeys.js';
import type { FastifyInstance } from 'fastify';
import { sql } from 'drizzle-orm';
import { unzipSync } from 'fflate';
import crypto from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startApp, stopApp, login, getDb, authGet } from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import {
  META_INVOICE_NUMBER,
  META_WRAPPED_DEK,
  META_WRAPPED_DEK_VERSION,
  expectedHeader,
  putRawObject,
} from '../../test/storageObjectMetadata.js';
import { buildApp } from '../app.js';
import { getEnv } from '../config/env.js';
import { assertBinaryIdentityLoaded } from '../storage/binaryIdentity.js';
import { KeyEnvelopeService, KeyEnvelopeUnwrapError } from '../services/KeyEnvelopeService.js';
import { photoInitBody } from '../../test/fixtures/attachmentInit.js';

const POLL_TIMEOUT_MS = 10_000;
const POLL_INTERVAL_MS = 100;

const ROTATED_ENV_KEYS = [
  'BINARY_AGE_RECIPIENT',
  'BINARY_AGE_RETIRED_RECIPIENTS',
  'BINARY_AGE_IDENTITY_PATH',
] as const;

type Generation = 'current' | 'legacy';
const GENERATIONS: ReadonlyArray<[Generation, number]> = [
  ['current', 2],
  ['legacy', 1],
];

interface WrittenPhoto {
  id: string;
  dek: Buffer;
  thumbDek: Buffer;
  plaintext: Buffer;
  wrappedDek: string;
}

interface IssuedInvoice {
  id: string;
  number: string;
  pdfDescriptorId: string;
  originalKey: string;
}

describe('Binary key rotation (#554, #1240)', () => {
  let rotated: FastifyInstance;
  let ownerToken: string;
  let keyringDir: string;
  let activeOnlyIdentity: string;
  let retiredOnlyIdentity: string;
  const savedEnv: Partial<Record<(typeof ROTATED_ENV_KEYS)[number], string | undefined>> = {};

  let projectId: string;
  const invoices = {} as Record<Generation, IssuedInvoice>;
  const photos = {} as Record<Generation, WrittenPhoto>;

  function get(url: string) {
    return rotated.inject({ method: 'GET', url, headers: { cookie: `session=${ownerToken}` } });
  }
  function post(url: string, payload?: Record<string, unknown>) {
    return rotated.inject({
      method: 'POST',
      url,
      headers: { cookie: `session=${ownerToken}` },
      ...(payload ? { payload } : {}),
    });
  }

  function encrypt(plaintext: Buffer, dek: Buffer): Buffer {
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', dek, nonce);
    return Buffer.concat([nonce, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  }

  async function wrapTo(key: AgeKeyPair, dek: Buffer): Promise<string> {
    const envelope = new KeyEnvelopeService(key);
    try {
      return Buffer.from(await envelope.wrap(dek)).toString('base64');
    } finally {
      envelope.close();
    }
  }

  /**
   * An object as the given format version stores it, written around the
   * code under test: version 2 carries the envelope in its body header,
   * version 1 in its metadata.
   */
  async function putObject(
    key: string,
    version: number,
    wrappedDek: string,
    ciphertext: Buffer,
    extra: Record<string, string> = {},
  ): Promise<void> {
    const [body, metadata] =
      version === 2
        ? [Buffer.concat([expectedHeader(wrappedDek), ciphertext]), {}]
        : [ciphertext, { [META_WRAPPED_DEK]: wrappedDek }];
    await putRawObject(key, body, {
      ...metadata,
      [META_WRAPPED_DEK_VERSION]: String(version),
      ...extra,
    });
  }

  /** A ready photo with real AES-256-GCM ciphertext, both DEKs wrapped to `key`. */
  async function writePhoto(
    generation: Generation,
    version: number,
    key: AgeKeyPair,
  ): Promise<WrittenPhoto> {
    const id = crypto.randomUUID();
    const plaintext = Buffer.from(`${generation} photo — ${id}`);
    const dek = crypto.randomBytes(32);
    const thumbDek = crypto.randomBytes(32);
    const wrappedDek = await wrapTo(key, dek);
    const wrappedThumbDek = await wrapTo(key, thumbDek);
    const ciphertext = encrypt(plaintext, dek);
    const thumbCiphertext = encrypt(Buffer.from(`thumbnail — ${id}`), thumbDek);
    const originalKey = `attachments/${projectId}/${id}.orig`;
    const thumbKey = `attachments/${projectId}/${id}.thumb`;
    await putObject(originalKey, version, wrappedDek, ciphertext);
    await putObject(thumbKey, version, wrappedThumbDek, thumbCiphertext);
    const headerBytes = (wrapped: string) => (version === 2 ? expectedHeader(wrapped).length : 0);
    await getDb().execute(sql`
      INSERT INTO attachments
        (id, project_id, status, kind, label, filename, mime_type, size_bytes,
         ciphertext_size_bytes, ciphertext_thumb_size_bytes, original_key, thumb_key,
         has_thumbnail, wrapped_dek, wrapped_thumb_dek, wrapped_dek_version)
      VALUES (${id}, ${projectId}, 'ready', 'photo', 'foto',
              ${`${generation}.jpg`}, 'image/jpeg', ${plaintext.length},
              ${headerBytes(wrappedDek) + ciphertext.length},
              ${headerBytes(wrappedThumbDek) + thumbCiphertext.length},
              ${originalKey}, ${thumbKey},
              TRUE, ${wrappedDek}, ${wrappedThumbDek}, ${version})
    `);
    return { id, dek, thumbDek, plaintext, wrappedDek };
  }

  /**
   * Turn a seeded invoice PDF into one stored before #1240: a new object
   * version in format 1, its DEK wrapped to the X25519 `key`, and
   * its row pointing at that envelope.
   */
  async function makeLegacy(invoice: IssuedInvoice, key: AgeKeyPair): Promise<void> {
    const res = await authGet(ownerToken, `/api/invoices/${invoice.id}/pdf`);
    if (res.statusCode !== 200) throw new Error(`phase-1 PDF download: ${res.statusCode}`);
    const dek = crypto.randomBytes(32);
    const wrappedDek = await wrapTo(key, dek);
    const ciphertext = encrypt(res.rawPayload, dek);
    await putObject(invoice.originalKey, 1, wrappedDek, ciphertext, {
      [META_INVOICE_NUMBER]: invoice.number,
    });
    await getDb().execute(sql`
      UPDATE attachments
         SET wrapped_dek = ${wrappedDek}, wrapped_dek_version = 1,
             ciphertext_size_bytes = ${ciphertext.length}
       WHERE id = ${invoice.pdfDescriptorId}
    `);
  }

  beforeAll(async () => {
    // --- Phase 1: key 1 (post-quantum) active, no retired keys --------
    await startApp();
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);

    const invoiceRows = (
      await getDb().execute(
        sql`SELECT i.id, i.number, i.rendered_pdf_binary_descriptor_id AS "pdfDescriptorId",
                   a.original_key AS "originalKey"
            FROM invoices i
            JOIN attachments a ON a.id = i.rendered_pdf_binary_descriptor_id
            WHERE i.status = 'issued'
            ORDER BY i.number
            LIMIT 2`,
      )
    ).rows as unknown as IssuedInvoice[];
    if (invoiceRows.length < 2)
      throw new Error('seed has fewer than two issued invoices with a PDF');
    [invoices.current, invoices.legacy] = invoiceRows as [IssuedInvoice, IssuedInvoice];

    const projectRow = (await getDb().execute(sql`SELECT id FROM projects ORDER BY number LIMIT 1`))
      .rows[0] as { id: string };
    projectId = projectRow.id;

    const env = getEnv();
    const key1: AgeKeyPair = {
      identity: readFileSync(env.BINARY_AGE_IDENTITY_PATH, 'utf-8').trim(),
      recipient: env.BINARY_AGE_RECIPIENT!,
    };
    const key0 = ageKeyPair('x25519');
    photos.current = await writePhoto('current', 2, key1);
    photos.legacy = await writePhoto('legacy', 1, key0);
    await makeLegacy(invoices.legacy, key0);

    // --- Phase 2: rotate — key 2 active, keys 1 and 0 retired ---------
    const key2 = ageKeyPair('pq');
    activeOnlyIdentity = key2.identity;
    retiredOnlyIdentity = key1.identity;

    keyringDir = mkdtempSync(path.join(os.tmpdir(), 'binary-key-rotation-'));
    const keyringPath = path.join(keyringDir, 'identity');
    writeFileSync(keyringPath, `${key2.identity}\n${key1.identity}\n${key0.identity}\n`, {
      mode: 0o600,
    });

    for (const key of ROTATED_ENV_KEYS) savedEnv[key] = process.env[key];
    process.env.BINARY_AGE_RECIPIENT = key2.recipient;
    process.env.BINARY_AGE_RETIRED_RECIPIENTS = `${key1.recipient},${key0.recipient}`;
    process.env.BINARY_AGE_IDENTITY_PATH = keyringPath;

    const rotatedEnv = getEnv();
    await assertBinaryIdentityLoaded({
      identityPath: rotatedEnv.BINARY_AGE_IDENTITY_PATH,
      configuredRecipient: rotatedEnv.BINARY_AGE_RECIPIENT!,
      retiredRecipients: rotatedEnv.BINARY_AGE_RETIRED_RECIPIENTS,
      waitTimeoutMs: 0,
      progressLogIntervalMs: 0,
    });

    // The fixtures are retired-key-only: the new active key cannot read them.
    const activeOnly = new KeyEnvelopeService({
      recipient: key2.recipient,
      identity: key2.identity,
    });
    try {
      for (const photo of Object.values(photos)) {
        await expect(
          activeOnly.unwrap(Buffer.from(photo.wrappedDek, 'base64')),
        ).rejects.toBeInstanceOf(KeyEnvelopeUnwrapError);
      }
    } finally {
      activeOnly.close();
    }

    rotated = buildApp({ logger: false, db: getDb(), rateLimit: false });
    await rotated.ready();
  });

  afterAll(async () => {
    await rotated?.close();
    for (const key of ROTATED_ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    if (keyringDir) rmSync(keyringDir, { recursive: true, force: true });
    await stopApp();
  });

  it.each(GENERATIONS)(
    'AC-517: a %s invoice PDF issued under a retired key downloads',
    async (generation) => {
      const res = await get(`/api/invoices/${invoices[generation].id}/pdf`);
      expect(res.statusCode).toBe(200);
      expect(res.rawPayload.subarray(0, 5).toString('utf-8')).toBe('%PDF-');
    },
  );

  it('AC-517: the invoice bulk export includes invoice PDFs issued under retired keys', async () => {
    const res = await post('/api/invoices/export', {
      ids: [invoices.current.id, invoices.legacy.id],
    });
    expect(res.statusCode).toBe(200);
    const entries = unzipSync(new Uint8Array(res.rawPayload));
    for (const invoice of Object.values(invoices)) {
      const pdf = entries[`${invoice.number}.pdf`];
      expect(pdf, invoice.number).toBeDefined();
      expect(Buffer.from(pdf!.subarray(0, 5)).toString('utf-8')).toBe('%PDF-');
    }
  });

  it.each(GENERATIONS)(
    'AC-517: a %s attachment written under a retired key opens, in its own format version',
    async (generation, version) => {
      const photo = photos[generation];
      const base = `/api/projects/${projectId}/attachments/${photo.id}/download-url`;
      for (const [url, dek] of [
        [base, photo.dek],
        [`${base}?variant=thumbnail`, photo.thumbDek],
      ] as const) {
        const res = await get(url);
        expect(res.statusCode, url).toBe(200);
        expect(res.json()).toMatchObject({
          dekMaterial: dek.toString('base64'),
          wrappedDekVersion: version,
        });
      }
    },
  );

  it.each(GENERATIONS)(
    'AC-517: a ZIP selection fetches a %s attachment written under a retired key',
    async (generation, version) => {
      const photo = photos[generation];
      const res = await post(`/api/projects/${projectId}/attachments/bulk-fetch`, {
        attachmentIds: [photo.id],
      });
      expect(res.statusCode).toBe(200);
      const [entry] = (res.json() as { data: Record<string, unknown>[] }).data;
      expect(entry).toMatchObject({
        originalDekMaterial: photo.dek.toString('base64'),
        thumbDekMaterial: photo.thumbDek.toString('base64'),
        wrappedDekVersion: version,
      });
    },
  );

  it(
    'AC-517: the full-account export includes binaries written under retired keys',
    { timeout: 15_000 },
    async () => {
      const created = await post('/api/export-jobs');
      expect(created.statusCode).toBe(201);
      const jobId = (created.json() as { id: string }).id;

      const deadline = Date.now() + POLL_TIMEOUT_MS;
      let status = 'pending';
      let errorDetail: unknown = null;
      while (Date.now() < deadline) {
        const res = await get(`/api/export-jobs/${jobId}`);
        ({ status, errorDetail } = res.json() as { status: string; errorDetail: unknown });
        if (status === 'ready' || status === 'failed') break;
        await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
      }
      expect(status, `errorDetail: ${JSON.stringify(errorDetail)}`).toBe('ready');

      const dl = await get(`/api/export-jobs/${jobId}/download`);
      expect(dl.statusCode).toBe(200);
      const entries = Object.entries(unzipSync(new Uint8Array(dl.rawPayload)));
      for (const [generation] of GENERATIONS) {
        expect(
          entries.some(([, bytes]) => Buffer.from(bytes).equals(photos[generation].plaintext)),
          `${generation} photo`,
        ).toBe(true);
        const pdf = entries.find(([name]) => name.includes(invoices[generation].pdfDescriptorId));
        expect(pdf, `${generation} invoice PDF entry`).toBeDefined();
        expect(Buffer.from(pdf![1].subarray(0, 5)).toString('utf-8')).toBe('%PDF-');
      }
    },
  );

  it('AC-400: keys wrapped after the rotation are wrapped for the active recipient only', async () => {
    const dek = crypto.randomBytes(32);
    const thumbDek = crypto.randomBytes(32);
    const init = await post(
      `/api/projects/${projectId}/attachments/init`,
      photoInitBody({
        dekMaterial: dek.toString('base64'),
        thumbDekMaterial: thumbDek.toString('base64'),
      }),
    );
    expect(init.statusCode).toBe(201);
    const attachmentId = (init.json() as { attachment: { id: string } }).attachment.id;

    const row = (
      await getDb().execute(
        sql`SELECT wrapped_dek, wrapped_thumb_dek FROM attachments WHERE id = ${attachmentId}`,
      )
    ).rows[0] as { wrapped_dek: string; wrapped_thumb_dek: string };

    const recipient = getEnv().BINARY_AGE_RECIPIENT!;
    const activeOnly = new KeyEnvelopeService({ recipient, identity: activeOnlyIdentity });
    const retiredOnly = new KeyEnvelopeService({ recipient, identity: retiredOnlyIdentity });
    try {
      for (const [wrapped, expected] of [
        [row.wrapped_dek, dek],
        [row.wrapped_thumb_dek, thumbDek],
      ] as const) {
        const envelope = Buffer.from(wrapped, 'base64');
        expect(Buffer.from(await activeOnly.unwrap(envelope))).toEqual(expected);
        await expect(retiredOnly.unwrap(envelope)).rejects.toBeInstanceOf(KeyEnvelopeUnwrapError);
      }
    } finally {
      activeOnly.close();
      retiredOnly.close();
    }
  });
});
