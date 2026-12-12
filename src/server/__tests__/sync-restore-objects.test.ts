/**
 * #627, #1240, AC-439 — the restore side of `scripts/sync-dev-to-vps.sh`
 * writes every synced object self-describing for the target.
 *
 * The sync re-wraps every row's envelope to the target's recipient
 * (`rewrap-dek-envelopes.sh`) and ships the bucket as a plain directory,
 * which holds no S3 metadata. `scripts/ops/restore-bucket-objects.py`
 * therefore rebuilds each object from its restored row, extracted by
 * `scripts/ops/restore-bucket-objects.sql`: the body header from the
 * row's envelope (the dumped one belongs to the source), the format
 * version and an invoice PDF's number as metadata. A version-1 source
 * object (envelope in metadata, none in the body) is converted to
 * version 2, and its row updated to match.
 *
 * Fixtures are app-written — two photos and an issued invoice — so rows,
 * join and objects are the real ones. Every row is re-wrapped before the
 * restore, as the sync does; one photo is turned into a version-1 source.
 * The proof: each object starts with its row's header, and the recovery
 * tool — which parses bodies with the domain parser and unwraps with the
 * binary identity alone, no database — reports every synced version
 * `recovered`, the invoice PDF with its number. The invoice PDF also
 * carries the target's own invoice lock, a photo only the bucket default.
 *
 * Runs against this file's `STORAGE_KEY_PREFIX` namespace. Requires
 * `python3` with boto3 (`python3-boto3`, docs/ops/local-dev.md).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  GetObjectCommand,
  HeadObjectCommand,
  NotFound,
  PutObjectCommand,
  PutObjectRetentionCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { eq, sql } from 'drizzle-orm';
import { startApp, stopApp, getDb, login, authGet, authPost } from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { photoInitBody } from '../../test/fixtures/attachmentInit.js';
import { freshDekMaterial } from '../../test/fixtures/presignedPut.js';
import { initAttachment, signAndPut } from '../../test/fixtures/attachmentUpload.js';
import {
  expectedHeader,
  headObjectMetadata,
  readObjectBody,
  META_INVOICE_NUMBER,
  META_WRAPPED_DEK,
  META_WRAPPED_DEK_VERSION,
} from '../../test/storageObjectMetadata.js';
import { KeyEnvelopeService } from '../services/KeyEnvelopeService.js';
import { GCM_OVERHEAD_BYTES } from '../../domain/clientEncryption.js';
import { AGE_HEADER, MAX_OBJECT_ENVELOPE_BYTES } from '../../domain/objectBody.js';
import { TEST_OBJECT_ENVELOPE } from '../../test/fixtures/objectEnvelope.js';
import { getEnv } from '../config/env.js';
import { attachments } from '../db/schema.js';
import { storageConfigFromEnv } from '../storage/fromEnv.js';
import { RESERVED_KEY_PREFIXES } from '../storage/keyNamespaces.js';
import { recoverObjects } from '../services/recoverObjects.js';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const scriptPath = path.join(repoRoot, 'scripts/ops/restore-bucket-objects.py');
const extractPath = path.join(repoRoot, 'scripts/ops/restore-bucket-objects.sql');
const year = new Date().getFullYear();
const DAY_MS = 86_400_000;
// Above the test bucket's 1-day default retention (docker/init-storage.sh),
// so the invoice lock is observable against it.
const INVOICE_LOCK_DAYS = 3;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The browser's client-side format: nonce(12) || ciphertext || tag(16). */
function encrypt(plaintext: Buffer, dekBase64: string): Buffer {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(dekBase64, 'base64'), nonce);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([nonce, body, cipher.getAuthTag()]);
}

async function readRow(id: string) {
  const rows = await getDb().select().from(attachments).where(eq(attachments.id, id)).limit(1);
  const row = rows[0];
  if (!row) throw new Error(`attachment row ${id} missing`);
  return row;
}

describe('sync restore: objects are rebuilt from their rows', () => {
  const env = getEnv();
  const storage = storageConfigFromEnv(env);
  const prefix = storage.keyPrefix ?? '';
  const s3 = new S3Client({
    endpoint: storage.endpoint,
    region: storage.region ?? 'us-east-1',
    credentials: { accessKeyId: storage.accessKey, secretAccessKey: storage.secretKey },
    forcePathStyle: true,
  });
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'sync-restore-'));
  const dumpDir = path.join(workDir, 'bucket');
  const orphanKey = `projects/sync-${crypto.randomUUID()}/orphan.orig`;
  const staleKey = `projects/sync-${crypto.randomUUID()}/stale.orig`;
  const reservedKeys = RESERVED_KEY_PREFIXES.map((p) => `${p}sync-${crypto.randomUUID()}`);

  let ownerToken: string;
  let photo: { id: string; original: string; thumb: string };
  /** Turned into a version-1 source before the dump. */
  let legacy: { id: string; original: string; thumb: string };
  let invoice: { id: string; key: string; number: string };
  /** A pending upload whose dumped body carries no valid header. */
  let pendingKey: string;
  const plaintexts = new Map<string, Buffer>();
  let cutoff: Date;
  let stdout: string;

  async function exists(key: string): Promise<boolean> {
    try {
      await s3.send(new HeadObjectCommand({ Bucket: storage.bucket, Key: prefix + key }));
      return true;
    } catch (err) {
      if (err instanceof NotFound) return false;
      throw err;
    }
  }

  async function currentVersion(key: string): Promise<string> {
    const res = await s3.send(new HeadObjectCommand({ Bucket: storage.bucket, Key: prefix + key }));
    return res.VersionId!;
  }

  /** Copy the object's bytes into the dump — the directory holds no metadata. */
  async function dump(key: string, transform: (body: Buffer) => Buffer = (b) => b): Promise<void> {
    const res = await s3.send(new GetObjectCommand({ Bucket: storage.bucket, Key: prefix + key }));
    const file = path.join(dumpDir, key);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, transform(Buffer.from(await res.Body!.transformToByteArray())));
  }

  /** Strip the version-2 header: what a version-1 object's body is. */
  function withoutHeader(body: Buffer): Buffer {
    return body.subarray(4 + body.readUInt32BE(0));
  }

  /** Re-wrap a row's envelopes, as `rewrap-dek-envelopes.sh` does for the target. */
  async function rewrapRow(id: string, envelopes: KeyEnvelopeService): Promise<void> {
    const row = await readRow(id);
    const rewrap = async (b64: string | null) =>
      b64 === null
        ? null
        : Buffer.from(
            await envelopes.wrap(await envelopes.unwrap(Buffer.from(b64, 'base64'))),
          ).toString('base64');
    await getDb()
      .update(attachments)
      .set({
        wrappedDek: await rewrap(row.wrappedDek),
        wrappedThumbDek: await rewrap(row.wrappedThumbDek),
      })
      .where(eq(attachments.id, id));
  }

  async function uploadReadyPhoto(projectId: string) {
    const originalPlain = crypto.randomBytes(180);
    const thumbPlain = crypto.randomBytes(120);
    const dek = freshDekMaterial();
    const thumbDek = freshDekMaterial();
    const init = await initAttachment(
      ownerToken,
      projectId,
      photoInitBody({
        sizeBytes: originalPlain.length,
        thumbSizeBytes: thumbPlain.length,
        dekMaterial: dek,
        thumbDekMaterial: thumbDek,
      }),
    );
    if (!init.thumbnailHeader) throw new Error('photo init returned no thumbnail header');
    await signAndPut(
      ownerToken,
      projectId,
      init,
      Buffer.concat([init.originalHeader, encrypt(originalPlain, dek)]),
      Buffer.concat([init.thumbnailHeader, encrypt(thumbPlain, thumbDek)]),
    );
    const complete = await authPost(
      ownerToken,
      `/api/projects/${projectId}/attachments/${init.attachment.id}/complete`,
    );
    expect(complete.statusCode).toBe(200);
    const row = await readRow(init.attachment.id);
    plaintexts.set(row.originalKey, originalPlain);
    plaintexts.set(row.thumbKey!, thumbPlain);
    return { id: row.id, original: row.originalKey, thumb: row.thumbKey! };
  }

  async function issueInvoice() {
    const pr = await authGet(ownerToken, '/api/projects?status=rechnung_faellig&limit=200');
    const project = (pr.json() as { data: { id: string }[] }).data[0];
    if (!project) throw new Error('seed missing a project in rechnung_faellig');
    const draft = await authPost(ownerToken, '/api/invoices', {
      projectId: project.id,
      lines: [
        {
          description: 'Anstrich Fassade',
          quantity: 1,
          unit: 'pauschal',
          unitPrice: 1500,
          taxRate: 19,
        },
      ],
      performanceDate: `${year}-04-10`,
    });
    expect(draft.statusCode).toBe(201);
    const issued = await authPost(ownerToken, `/api/invoices/${draft.json().id}/issue`, {
      expectedVersion: draft.json().version,
    });
    expect(issued.statusCode).toBe(200);
    const { number, renderedPdfBinaryDescriptorId: id } = issued.json() as {
      number: string;
      renderedPdfBinaryDescriptorId: string;
    };
    return { id, key: (await readRow(id)).originalKey, number };
  }

  /** The restore's extract, run as written, rows joined into the helper's TSV. */
  async function extractTsv(): Promise<string> {
    const res = await getDb().execute(sql.raw(readFileSync(extractPath, 'utf8')));
    return res.rows.map((row) => Object.values(row).map(String).join('\t') + '\n').join('');
  }

  beforeAll(async () => {
    await startApp();
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    const res = await authGet(ownerToken, '/api/projects?limit=200');
    const project = (res.json().data as { id: string; number: string }[]).find(
      (row) => row.number === `${year}-007`,
    );
    if (!project) throw new Error(`seed missing ${year}-007`);

    photo = await uploadReadyPhoto(project.id);
    legacy = await uploadReadyPhoto(project.id);
    invoice = await issueInvoice();
    for (const key of [photo.original, photo.thumb, invoice.key]) await dump(key);
    for (const key of [legacy.original, legacy.thumb]) await dump(key, withoutHeader);
    // A version-1 row stores the ciphertext size alone, without a header.
    await getDb()
      .update(attachments)
      .set({
        wrappedDekVersion: 1,
        ciphertextSizeBytes: plaintexts.get(legacy.original)!.length + GCM_OVERHEAD_BYTES,
        ciphertextThumbSizeBytes: plaintexts.get(legacy.thumb)!.length + GCM_OVERHEAD_BYTES,
      })
      .where(eq(attachments.id, legacy.id));

    const envelopes = new KeyEnvelopeService({
      recipient: env.BINARY_AGE_RECIPIENT!,
      identity: readFileSync(env.BINARY_AGE_IDENTITY_PATH!, 'utf8').trim(),
    });
    try {
      for (const id of [photo.id, legacy.id, invoice.id]) await rewrapRow(id, envelopes);
    } finally {
      envelopes.close();
    }
    mkdirSync(path.join(dumpDir, path.dirname(orphanKey)), { recursive: true });
    writeFileSync(path.join(dumpDir, orphanKey), 'no row');
    // Never completed, so nothing checked its header.
    const pending = await initAttachment(ownerToken, project.id, photoInitBody());
    pendingKey = (await readRow(pending.attachment.id)).originalKey;
    mkdirSync(path.join(dumpDir, path.dirname(pendingKey)), { recursive: true });
    writeFileSync(path.join(dumpDir, pendingKey), 'not a header');

    // Target-only keys: one the dump no longer has, and the deploy-probe
    // namespace the target owns.
    for (const key of [staleKey, ...reservedKeys]) {
      await s3.send(new PutObjectCommand({ Bucket: storage.bucket, Key: prefix + key, Body: 'x' }));
    }

    await sleep(1100);
    cutoff = new Date();
    await sleep(1100);

    const tsvPath = path.join(workDir, 'objects.tsv');
    writeFileSync(tsvPath, await extractTsv());
    ({ stdout } = await execFileAsync('python3', [scriptPath], {
      env: {
        PATH: process.env.PATH,
        B2_ENDPOINT: storage.endpoint,
        B2_BUCKET: storage.bucket,
        B2_KEY: storage.accessKey,
        B2_SECRET: storage.secretKey,
        SOURCE_DIR: dumpDir,
        OBJECTS_TSV: tsvPath,
        KEY_PREFIX: prefix,
        INVOICE_OBJECT_LOCK_DAYS: String(INVOICE_LOCK_DAYS),
      },
    }));
  }, 120_000);

  afterAll(async () => {
    await stopApp();
    s3.destroy();
    rmSync(workDir, { recursive: true, force: true });
  });

  it("each synced object starts with its row's envelope header and carries version 2 metadata", async () => {
    const rows = await Promise.all([photo.id, legacy.id, invoice.id].map(readRow));
    for (const row of rows) {
      const objects: Array<[string, string | null]> = [[row.originalKey, row.wrappedDek]];
      if (row.thumbKey) objects.push([row.thumbKey, row.wrappedThumbDek]);
      for (const [key, wrappedDek] of objects) {
        const header = expectedHeader(wrappedDek!);
        const body = await readObjectBody(key);
        expect(body.subarray(0, header.length).equals(header), key).toBe(true);
        const metadata = await headObjectMetadata(key);
        expect(metadata[META_WRAPPED_DEK_VERSION], key).toBe('2');
        expect(metadata, key).not.toHaveProperty(META_WRAPPED_DEK);
      }
    }
    expect((await headObjectMetadata(invoice.key))[META_INVOICE_NUMBER]).toBe(invoice.number);
  });

  it('every synced object decrypts with the binary identity alone; the invoice PDF carries its number', async () => {
    const outDir = path.join(workDir, 'recovered');
    const identityPath = env.BINARY_AGE_IDENTITY_PATH!;
    const result = await recoverObjects({ storage, identityPath, since: cutoff, outDir });

    expect(result.failedCount).toBe(0);
    expect(result.entries.map((e) => e.key).sort()).toEqual(
      [photo.original, photo.thumb, legacy.original, legacy.thumb, invoice.key].sort(),
    );
    for (const key of [photo.original, photo.thumb, legacy.original, legacy.thumb]) {
      const entry = result.entries.find((e) => e.key === key)!;
      expect(readFileSync(path.join(outDir, entry.file!))).toEqual(plaintexts.get(key));
    }
    expect(result.entries.find((e) => e.key === invoice.key)!.invoiceNumber).toBe(invoice.number);
  });

  it('points each row at the version it wrote; a converted row also gets version 2 and its new sizes', async () => {
    const legacyRow = await readRow(legacy.id);
    // Computed from the row's new envelope and the plaintext, not read
    // back from the objects the script wrote.
    const storedSize = (wrappedDek: string | null, key: string) =>
      expectedHeader(wrappedDek!).length + plaintexts.get(key)!.length + GCM_OVERHEAD_BYTES;
    expect(stdout.trim().split('\n').sort()).toEqual(
      [
        `UPDATE public.attachments SET version_id='${await currentVersion(photo.original)}', thumb_version_id='${await currentVersion(photo.thumb)}' WHERE id='${photo.id}';`,
        `UPDATE public.attachments SET version_id='${await currentVersion(legacy.original)}', thumb_version_id='${await currentVersion(legacy.thumb)}', wrapped_dek_version=2, ciphertext_size_bytes=${storedSize(legacyRow.wrappedDek, legacy.original)}, ciphertext_thumb_size_bytes=${storedSize(legacyRow.wrappedThumbDek, legacy.thumb)} WHERE id='${legacy.id}';`,
        `UPDATE public.attachments SET version_id='${await currentVersion(invoice.key)}' WHERE id='${invoice.id}';`,
      ].sort(),
    );
  });

  // The restricted test user cannot read retention back (no
  // s3:GetObjectRetention, parity with the B2 app key), so the lock is
  // observed by behaviour: a Compliance lock cannot be shortened. The
  // helper wrote after `cutoff`, so a lock of the full INVOICE_LOCK_DAYS
  // ends after `cutoff` + 3 days: moving it to a minute before is refused
  // (MinIO: InvalidRequest, "WORM protected"). The photo's 1-day bucket
  // default accepts the same date as an extension.
  it("gives the invoice PDF the target's invoice lock and the photo only the bucket default", async () => {
    const justShortOfLock = new Date(cutoff.getTime() + INVOICE_LOCK_DAYS * DAY_MS - 60_000);
    const retainUntil = (key: string) =>
      s3.send(
        new PutObjectRetentionCommand({
          Bucket: storage.bucket,
          Key: prefix + key,
          Retention: { Mode: 'COMPLIANCE', RetainUntilDate: justShortOfLock },
        }),
      );
    await expect(retainUntil(invoice.key)).rejects.toMatchObject({ name: 'InvalidRequest' });
    await expect(retainUntil(photo.original)).resolves.toBeDefined();
  });

  it('mirrors the dump: a key absent from it is removed, a row-less file is not shipped, the probe namespace is left alone', async () => {
    expect(await exists(staleKey)).toBe(false);
    expect(await exists(orphanKey)).toBe(false);
    for (const key of reservedKeys) expect(await exists(key), key).toBe(true);
  });

  it('leaves a pending upload out: its unchecked body neither stops the restore nor ships', async () => {
    expect(await exists(pendingKey)).toBe(false);
  });

  it('refuses a version-2 body whose envelope length exceeds the cap, before any write', async () => {
    const dir = mkdtempSync(path.join(workDir, 'oversized-'));
    const key = `projects/sync-${crypto.randomUUID()}/oversized.orig`;
    const envelope = Buffer.alloc(MAX_OBJECT_ENVELOPE_BYTES + 1, 0x41);
    Buffer.from(AGE_HEADER).copy(envelope);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(envelope.length);
    mkdirSync(path.join(dir, 'bucket', path.dirname(key)), { recursive: true });
    writeFileSync(
      path.join(dir, 'bucket', key),
      Buffer.concat([length, envelope, crypto.randomBytes(64)]),
    );
    const tsvPath = path.join(dir, 'objects.tsv');
    const wrapped = TEST_OBJECT_ENVELOPE.wrappedDek;
    writeFileSync(
      tsvPath,
      [crypto.randomUUID(), key, '', wrapped, '', '2', '', '', ''].join('\t') + '\n',
    );

    await expect(
      execFileAsync('python3', [scriptPath], {
        env: {
          PATH: process.env.PATH,
          B2_ENDPOINT: storage.endpoint,
          B2_BUCKET: storage.bucket,
          B2_KEY: storage.accessKey,
          B2_SECRET: storage.secretKey,
          SOURCE_DIR: path.join(dir, 'bucket'),
          OBJECTS_TSV: tsvPath,
          KEY_PREFIX: prefix,
          INVOICE_OBJECT_LOCK_DAYS: String(INVOICE_LOCK_DAYS),
        },
      }),
    ).rejects.toMatchObject({ stderr: expect.stringContaining('malformed version-2 header') });
    expect(await exists(key)).toBe(false);
  });
});
