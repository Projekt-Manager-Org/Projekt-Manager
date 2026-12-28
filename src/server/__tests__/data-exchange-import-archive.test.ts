/**
 * Integration tests: what an uploaded archive does to the deployment —
 * refused without a change, or restored (verification.md §15.14, data-model.md
 * §5.8). The routes before it: `data-exchange-import-job.test.ts`; the rules
 * for the business data itself: `data-exchange-import-envelope.test.ts`.
 *
 * Archives come from a real export. A real ciphertext object and wrapped DEK
 * back every attachment, since the export decrypts them. The tests stage the
 * archive and run the job themselves, except where the session or the route's
 * configuration matters.
 *
 * `INVOICE_OBJECT_LOCK_DAYS` is 1 here, so invoice PDFs are stored with a lock.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { sql } from 'drizzle-orm';
import { unzipSync, zipSync } from 'fflate';
import sharp from 'sharp';
import crypto from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type pg from 'pg';

import {
  startApp,
  stopApp,
  getApp,
  login,
  authGet,
  authPost,
  expectedVersion,
  projectIdsInStatus,
} from '../../test/api-helpers.js';
import { exportEnvelope } from '../../test/data-exchange-helpers.js';
import {
  SEED_DEFAULT_PASSWORD,
  SEED_USERS,
  EXPECTED_RESTORE_PHRASE,
} from '../../test/seedAssumptions.js';
import { createDatabase, type Database } from '../db/connection.js';
import type { AttachmentStorageClient } from '../storage/client.js';
import { createStorageClientFromEnv } from '../storage/fromEnv.js';
import { KeyEnvelopeService } from '../services/KeyEnvelopeService.js';
import { DataExchangeJobService } from '../services/DataExchangeJobService.js';
import { runTakeoutImport } from '../services/takeout-import-runner.js';
import { runTakeoutStagingReaper } from '../services/takeout-staging-reaper.js';
import { ImportService } from '../services/ImportService.js';
import { stagedArtifactPath } from '../services/takeout-staging.js';
import { subscribe, unsubscribe } from '../sse/bus.js';
import { getEnv } from '../config/env.js';
import {
  expectSelfDescribing,
  expectedHeader,
  putRawObject,
  readObjectBody,
  META_INVOICE_NUMBER,
  META_WRAPPED_DEK_VERSION,
} from '../../test/storageObjectMetadata.js';
import { ATTACHMENT_CONFIG } from '../../config/attachmentConfig.js';
import { STRINGS } from '../../config/strings.js';
import type { Envelope } from '../../domain/dataExchange.js';
import type {
  Manifest,
  ManifestFileEntry,
  MissingAttachment,
} from '../services/takeout-archive-layout.js';

interface JobRow {
  id: string;
  status: 'pending' | 'running' | 'ready' | 'failed';
  errorDetail: string | null;
}

interface AttachmentRow {
  original_key: string;
  wrapped_dek: string;
  thumb_key: string | null;
  wrapped_thumb_dek: string | null;
  has_thumbnail: boolean;
  version_id: string | null;
  thumb_version_id: string | null;
  ciphertext_size_bytes: number;
  ciphertext_thumb_size_bytes: number | null;
}

/** An opened archive a test edits. */
interface OpenArchive {
  manifest: Manifest;
  data: Envelope;
  files: ManifestFileEntry[];
  missing: MissingAttachment[];
  entries: Record<string, Uint8Array>;
}

const POLL_TIMEOUT_MS = 15_000;
const TEST_TIMEOUT_MS = 30_000;
const POLL_INTERVAL_MS = 100;
const INVOICE_LOCK_DAYS = 1;
const TTL_MINUTES = 1440;

const sha256 = (bytes: Uint8Array): string =>
  crypto.createHash('sha256').update(bytes).digest('hex');

const DATA = 'Technik/data.json';
const MANIFEST = 'Technik/manifest.json';

/** Edit an archive; `data.json`'s size and hash in the manifest follow the edit. */
function edit(archive: Buffer, change: (archive: OpenArchive) => void): Buffer {
  const entries = unzipSync(new Uint8Array(archive));
  const json = (name: string) => JSON.parse(Buffer.from(entries[name]!).toString('utf-8'));
  const manifest = json(MANIFEST) as Manifest;
  const { files, missing } = manifest;
  const open: OpenArchive = { manifest, data: json(DATA) as Envelope, files, missing, entries };
  const data = open.files.find((f) => f.zipPath === DATA)!;

  const dataBytes = Buffer.from(JSON.stringify(open.data));
  change(open);
  const changed = Buffer.from(JSON.stringify(open.data));
  if (!changed.equals(dataBytes)) {
    entries[DATA] = new Uint8Array(changed);
    data.sizeBytes = changed.length;
    data.sha256 = sha256(changed);
  }
  manifest.files = open.files;
  manifest.missing = open.missing;
  entries[MANIFEST] = new Uint8Array(Buffer.from(JSON.stringify(manifest)));
  return Buffer.from(zipSync(entries));
}

/** Take an attachment out of data.json, the manifest and the zip alike. */
function dropAttachment(archive: OpenArchive, id: string): void {
  archive.data.attachments = archive.data.attachments.filter((a) => a.id !== id);
  delete archive.entries[archive.files.find((f) => f.attachmentId === id)!.zipPath];
  archive.files = archive.files.filter((f) => f.attachmentId !== id);
}

describe('Import archive', { timeout: TEST_TIMEOUT_MS }, () => {
  let db: Database;
  let pool: pg.Pool;
  let storage: AttachmentStorageClient;
  let identity: string;
  let recipient: string;
  let ownerToken: string;
  let projectId: string;
  let previousLockDays: string | undefined;

  // -------------------------------------------------------------------
  // Seed one `status='ready'` attachment with REAL backing ciphertext so
  // the export job decrypts and bundles it (and the restore re-creates
  // it). Mirrors data-exchange-export-archive.test.ts's helper. Returns
  // the row id + the original plaintext for the byte-equality check.
  // Raw-SQL attachment seeding is allowlisted under __tests__/ per the
  // ADR-0021 architecture check.
  // -------------------------------------------------------------------
  async function seedReadyAttachment(opts: {
    plaintext: Buffer;
    fileName: string;
    /** Default 'binary' (application/pdf); pass 'photo' to seed an image row. */
    kind?: 'photo' | 'binary';
    mimeType?: string;
    label?: string;
  }): Promise<{ id: string; plaintext: Buffer; fileName: string }> {
    const kind = opts.kind ?? 'binary';
    const label = opts.label ?? 'sonstiges';
    const mimeType = opts.mimeType ?? 'application/pdf';
    const id = crypto.randomUUID();
    const dek = crypto.randomBytes(32);
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', dek, nonce);
    const body = Buffer.concat([cipher.update(opts.plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    const ciphertext = Buffer.concat([nonce, body, tag]); // nonce(12)||ct||tag(16)

    const svc = new KeyEnvelopeService({ recipient, identity });
    let wrapped: string;
    try {
      wrapped = Buffer.from(await svc.wrap(dek)).toString('base64');
    } finally {
      svc.close();
    }

    // A version-2 object, written around the code under test.
    const originalKey = `attachments/${projectId}/${id}.orig`;
    const stored = Buffer.concat([expectedHeader(wrapped), ciphertext]);
    await putRawObject(originalKey, stored, { [META_WRAPPED_DEK_VERSION]: '2' });

    // Seeded WITHOUT a thumbnail (has_thumbnail FALSE, thumb columns null):
    // the export carries only originals (EnvelopeAttachment has no thumb), so
    // a thumbnail on the RESTORED row can only come from server-side regen.
    await db.execute(sql`
      INSERT INTO attachments
        (id, project_id, status, kind, label, filename, mime_type, size_bytes,
         ciphertext_size_bytes, original_key, has_thumbnail,
         wrapped_dek, wrapped_dek_version)
      VALUES (${id}, ${projectId}, 'ready', ${kind}, ${label},
              ${opts.fileName}, ${mimeType}, ${opts.plaintext.length},
              ${stored.length}, ${originalKey}, FALSE, ${wrapped}, 2)
    `);
    return { id, plaintext: opts.plaintext, fileName: opts.fileName };
  }

  /** Export the deployment as it is; the archive's bytes. */
  async function exportArchive(): Promise<Buffer> {
    const created = await authPost(ownerToken, '/api/export-jobs');
    expect(created.statusCode).toBe(201);
    const { id } = created.json() as JobRow;
    expect(await jobEnd(id)).toMatchObject({ status: 'ready' });
    const res = await authGet(ownerToken, `/api/export-jobs/${id}/download`);
    expect(res.statusCode).toBe(200);
    return res.rawPayload as Buffer;
  }

  /** Wait on the job row itself: unlike the API, it outlives the session. */
  async function jobEnd(jobId: string): Promise<JobRow> {
    const deadline = Date.now() + POLL_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const job = await new DataExchangeJobService(db).get(jobId);
      if (job!.status === 'ready' || job!.status === 'failed') return job as JobRow;
      await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    }
    throw new Error(`job ${jobId} did not end within ${POLL_TIMEOUT_MS}ms`);
  }

  /**
   * Stage `archive` and run its import job to the end. Returns how it ended,
   * the events broadcast meanwhile and the technical cause it logged.
   */
  async function runImport(archive: Buffer, jobStorage = storage) {
    const jobs = new DataExchangeJobService(db);
    const { id } = await jobs.create('import', null);
    const stagingDir = getEnv().TAKEOUT_STAGING_DIR;
    const stagedPath = stagedArtifactPath(stagingDir, 'import', id);
    mkdirSync(stagingDir, { recursive: true });
    writeFileSync(stagedPath, archive);
    await jobs.markRunningIfPending(id, { bytesTotal: archive.length, archiveRef: stagedPath });

    const frames: string[] = [];
    const connection = { write: (chunk: string) => void frames.push(chunk) };
    const error = vi.fn();
    subscribe(connection);
    try {
      await runTakeoutImport({
        db,
        jobs,
        storage: jobStorage,
        jobId: id,
        stagedPath,
        logger: { info: vi.fn(), error },
        binaryAgeRecipient: recipient,
        binaryAgeIdentityPath: process.env.BINARY_AGE_IDENTITY_PATH!,
        invoiceObjectLockDays: INVOICE_LOCK_DAYS,
      });
    } finally {
      unsubscribe(connection);
    }
    const { status, errorDetail } = (await jobs.get(id))!;
    const failure = error.mock.calls
      .map(([line]) => line as { event: string; jobId: string; error_hint: string })
      .find((line) => line.event === 'takeout-import-failed' && line.jobId === id);
    const events = frames.join('').match(/^event: \S+/gm) ?? [];
    return { id, status, errorDetail, stagedPath, events, cause: failure?.error_hint };
  }

  /** Import `archive` through the routes, as the Daten view does; returns the job's id. */
  async function importOverHttp(archive: Buffer): Promise<string> {
    const created = await getApp().inject({
      method: 'POST',
      url: '/api/import-jobs',
      headers: { cookie: `session=${ownerToken}`, 'upload-length': String(archive.length) },
      payload: { override: true, confirmation_phrase: EXPECTED_RESTORE_PHRASE },
    });
    expect(created.statusCode).toBe(201);
    const { id } = created.json() as JobRow;
    const uploaded = await getApp().inject({
      method: 'PATCH',
      url: `/api/import-jobs/${id}/archive`,
      headers: {
        cookie: `session=${ownerToken}`,
        'upload-offset': '0',
        'content-type': 'application/offset+octet-stream',
      },
      payload: archive,
    });
    expect(uploaded.statusCode).toBe(200);
    return id;
  }

  /** Storage whose uploads fail from the `nth` on. */
  function storageFailingFrom(nth: number): AttachmentStorageClient {
    let uploads = 0;
    return new Proxy(storage, {
      get(target, prop) {
        if (prop === 'upload') {
          return (...args: Parameters<AttachmentStorageClient['upload']>) =>
            ++uploads >= nth ? Promise.reject(new Error('storage down')) : target.upload(...args);
        }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  async function attachmentRow(id: string): Promise<AttachmentRow> {
    const { rows } = await db.execute(sql`SELECT * FROM attachments WHERE id = ${id}`);
    expect(rows).toHaveLength(1);
    return rows[0] as unknown as AttachmentRow;
  }

  /** Decrypt a stored object with the key its row holds, around the code under test. */
  async function decryptObject(
    key: string,
    wrappedDek: string,
  ): Promise<{ dek: Buffer; plain: Buffer }> {
    const ciphertext = (await readObjectBody(key)).subarray(expectedHeader(wrappedDek).length);
    const svc = new KeyEnvelopeService({ recipient, identity });
    try {
      const dek = Buffer.from(await svc.unwrap(Buffer.from(wrappedDek, 'base64')));
      const decipher = crypto.createDecipheriv('aes-256-gcm', dek, ciphertext.subarray(0, 12));
      decipher.setAuthTag(ciphertext.subarray(-16));
      const plain = Buffer.concat([
        decipher.update(ciphertext.subarray(12, -16)),
        decipher.final(),
      ]);
      return { dek, plain };
    } finally {
      svc.close();
    }
  }

  /** Everything an export carries, as the deployment holds it now. */
  async function deployment(): Promise<Omit<Envelope, 'exported_at'>> {
    const { exported_at: _exportedAt, ...data } = await exportEnvelope();
    return data;
  }

  /** Issue a draft invoice on a `rechnung_faellig` project; the issue renders its PDF. */
  async function issueInvoice(
    token: string,
  ): Promise<{ id: string; projectId: string; number: string; descriptorId: string }> {
    const [projectId] = await projectIdsInStatus(token, 'rechnung_faellig');
    if (!projectId) throw new Error('seed missing a project in rechnung_faellig');
    const draft = await authPost(token, '/api/invoices', {
      projectId,
      lines: [
        {
          description: 'Anstrich Fassade',
          quantity: 1,
          unit: 'pauschal',
          unitPrice: 1500,
          taxRate: 19,
        },
      ],
      performanceDate: '2026-04-10',
    });
    expect(draft.statusCode).toBe(201);
    const id = (draft.json() as { id: string }).id;
    const issued = await authPost(
      token,
      `/api/invoices/${id}/issue`,
      await expectedVersion(token, `/api/invoices/${id}`),
    );
    expect(issued.statusCode).toBe(200);
    const { number, renderedPdfBinaryDescriptorId: descriptorId } = issued.json() as {
      number: string;
      renderedPdfBinaryDescriptorId: string;
    };
    return { id, projectId, number, descriptorId };
  }

  beforeAll(async () => {
    previousLockDays = process.env.INVOICE_OBJECT_LOCK_DAYS;
    process.env.INVOICE_OBJECT_LOCK_DAYS = String(INVOICE_LOCK_DAYS);
    await startApp();
    ({ db, pool } = createDatabase());
    storage = createStorageClientFromEnv(getEnv());
    recipient = process.env.BINARY_AGE_RECIPIENT!;
    identity = readFileSync(process.env.BINARY_AGE_IDENTITY_PATH!, 'utf-8').trim();
    const { rows } = await db.execute(
      sql`SELECT id FROM projects WHERE NOT deleted ORDER BY id LIMIT 1`,
    );
    projectId = rows[0]!.id as string;
  });

  afterAll(async () => {
    await stopApp();
    await pool.end();
    if (previousLockDays === undefined) delete process.env.INVOICE_OBJECT_LOCK_DAYS;
    else process.env.INVOICE_OBJECT_LOCK_DAYS = previousLockDays;
  });

  /** The seed without its invoices and their PDFs; an import ended the session. */
  async function reset(): Promise<void> {
    await db.execute(sql`DELETE FROM data_exchange_job`);
    // Past the delete guard on purpose (docs/ops/remove-protected-data.md);
    // TRUNCATE would take the drafts too.
    await db.transaction(async (tx) => {
      await tx.execute(sql`ALTER TABLE invoices DISABLE TRIGGER invoices_block_delete`);
      await tx.execute(sql`DELETE FROM invoices WHERE status <> 'draft'`);
      await tx.execute(sql`ALTER TABLE invoices ENABLE TRIGGER invoices_block_delete`);
    });
    await db.execute(sql`DELETE FROM attachments`);
    await db.execute(sql`DELETE FROM customers WHERE name = 'Nur im Ziel'`);
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
  }

  beforeEach(reset);

  /** A Word document is a zip itself; its images hold zip signatures verbatim. */
  const wordDocument = (): Buffer => {
    const image = () => new Uint8Array(crypto.randomBytes(200 * 1024));
    return Buffer.from(
      zipSync({
        'word/document.xml': new TextEncoder().encode('<w:document/>'),
        'word/media/image1.jpg': image(),
        'word/media/image2.jpg': image(),
      }),
    );
  };

  describe('restores', () => {
    it.each([
      ['AC-594, AC-439: a PDF', 'angebot.pdf', () => crypto.randomBytes(2048)],
      ['AC-594, #1389: a Word document holding images', 'angebot.docx', wordDocument],
      // The cap bounds an upload, not a restore (data-model.md §5.13).
      [
        'AC-594: a file over the upload cap',
        'aufmass.pdf',
        () => crypto.randomBytes(ATTACHMENT_CONFIG.perFileCapBytes + 1),
      ],
    ])('%s byte-equal, with its data unchanged', async (_label, fileName, content) => {
      const plaintext = content();
      const { id } = await seedReadyAttachment({ plaintext, fileName, label: 'angebot' });
      await db.execute(sql`
        UPDATE attachments SET created_at = '2026-02-03T04:05:06Z',
          created_by = (SELECT id FROM users WHERE username = ${SEED_USERS.office.username})
        WHERE id = ${id}`);
      const before = await deployment();

      const result = await runImport(await exportArchive());

      expect(result).toMatchObject({ status: 'ready', errorDetail: null });
      expect((await deployment()).attachments).toEqual(before.attachments);
      const row = await attachmentRow(id);
      await expectSelfDescribing(row.original_key, row.wrapped_dek);
      expect((await decryptObject(row.original_key, row.wrapped_dek)).plain.equals(plaintext)).toBe(
        true,
      );
    });

    it('AC-594, AC-909: the Papierkorb is not exported; it and everything added since are gone after the import', async () => {
      const add = (fileName: string) =>
        seedReadyAttachment({ plaintext: crypto.randomBytes(256), fileName });
      const kept = await add('behalten.pdf');
      const trash = async ({ id }: { id: string }) =>
        db.execute(
          sql`UPDATE attachments SET status = 'hidden', hidden_at = now() WHERE id = ${id}`,
        );
      await trash(await add('im-papierkorb.pdf'));
      const exported = await deployment();
      const archive = await exportArchive();

      await add('neu.pdf');
      await trash(await add('neu-im-papierkorb.pdf'));
      await db.execute(sql`INSERT INTO customers (name) VALUES ('Nur im Ziel')`);

      expect((await runImport(archive)).status).toBe('ready');

      expect(await deployment()).toEqual(exported);
      const { rows } = await db.execute(sql`SELECT id, status FROM attachments`);
      expect(rows).toEqual([{ id: kept.id, status: 'ready' }]);
    });

    // A table that the import empties and the archive lacks would lose its rows
    // for good. Covers the tables the seed fills.
    it('AC-594: no table loses rows over an export and its import, bar the listed ones', async () => {
      const MAY_SHRINK: Record<string, string> = {
        sessions: 'users sign in again (AC-597)',
        push_subscriptions: 'bound to a device and to this instance; users register again',
      };
      await seedReadyAttachment({ plaintext: crypto.randomBytes(512), fileName: 'keep.pdf' });
      const { rows } = await db.execute(sql`
        SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`);
      const tables = rows.map((r) => r.table_name as string);
      expect(tables).toEqual(expect.arrayContaining(Object.keys(MAY_SHRINK)));
      const counts = async () => {
        const count: Record<string, number> = {};
        for (const table of tables) {
          const res = await db.execute(
            sql`SELECT count(*)::int AS c FROM ${sql.identifier(table)}`,
          );
          count[table] = res.rows[0]!.c as number;
        }
        return count;
      };
      const archive = await exportArchive();
      const before = await counts();

      expect((await runImport(archive)).status).toBe('ready');

      const after = await counts();
      const shrunk = tables.filter((t) => after[t]! < before[t]! && !(t in MAY_SHRINK));
      expect(shrunk).toEqual([]);
    });

    it('AC-596, AC-401, AC-439, AC-422, AC-447: a photo gets a new WebP thumbnail with a key of its own, and both come back from the Papierkorb', async () => {
      const photo = await sharp({
        create: { width: 800, height: 600, channels: 3, background: { r: 30, g: 90, b: 160 } },
      })
        .jpeg()
        .toBuffer();
      const { id } = await seedReadyAttachment({
        plaintext: photo,
        fileName: 'baustelle.jpg',
        kind: 'photo',
        mimeType: 'image/jpeg',
        label: 'foto',
      });

      expect((await runImport(await exportArchive())).status).toBe('ready');

      const row = await attachmentRow(id);
      expect(row.has_thumbnail).toBe(true);
      await expectSelfDescribing(row.thumb_key!, row.wrapped_thumb_dek);
      const original = await decryptObject(row.original_key, row.wrapped_dek);
      const thumb = await decryptObject(row.thumb_key!, row.wrapped_thumb_dek!);
      expect(thumb.dek.equals(original.dek)).toBe(false);
      expect(await sharp(thumb.plain).metadata()).toMatchObject({
        format: 'webp',
        width: 320,
        height: 240,
      });
      // The storage totals sum these two (data-model.md §5.14).
      expect([row.ciphertext_size_bytes, row.ciphertext_thumb_size_bytes].map(Number)).toEqual([
        (await readObjectBody(row.original_key)).length,
        (await readObjectBody(row.thumb_key!)).length,
      ]);

      // The Papierkorb restores each object from the version id its row holds.
      ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
      const url = `/api/projects/${projectId}/attachments/${id}`;
      const hidden = await getApp().inject({
        method: 'DELETE',
        url,
        headers: { cookie: `session=${ownerToken}` },
      });
      expect(hidden.statusCode).toBeLessThan(300);
      expect((await authPost(ownerToken, `${url}/restore`)).statusCode).toBe(200);
      const back = await attachmentRow(id);
      const { plain } = await decryptObject(back.original_key, back.wrapped_dek);
      expect(plain.equals(photo)).toBe(true);
      const backThumb = await decryptObject(back.thumb_key!, back.wrapped_thumb_dek!);
      expect(backThumb.plain.equals(thumb.plain)).toBe(true);
    });

    it('#460: only JPEG, PNG and WebP bytes get a thumbnail; other formats restore without one', async () => {
      // Pins the decoder allowlist both ways — a misspelled operation name in
      // sharp.block/unblock fails silently. JPEG is covered by the test above.
      // Rejected formats are declared image/jpeg: the label never picks the loader.
      const raster = () =>
        sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 0, g: 0, b: 0 } } });
      const svg = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="48"><rect width="64" height="48"/></svg>',
      );
      const cases = [
        { name: 'png', bytes: await raster().png().toBuffer(), mimeType: 'image/png', thumb: true },
        {
          name: 'webp',
          bytes: await raster().webp().toBuffer(),
          mimeType: 'image/webp',
          thumb: true,
        },
        { name: 'svg', bytes: svg, mimeType: 'image/jpeg', thumb: false },
        {
          name: 'gif',
          bytes: await raster().gif().toBuffer(),
          mimeType: 'image/jpeg',
          thumb: false,
        },
        {
          name: 'tiff',
          bytes: await raster().tiff().toBuffer(),
          mimeType: 'image/jpeg',
          thumb: false,
        },
      ] as const;
      const seeded = [];
      for (const c of cases) {
        const { id } = await seedReadyAttachment({
          plaintext: c.bytes,
          fileName: `${c.name}.jpg`,
          kind: 'photo',
          mimeType: c.mimeType,
          label: 'foto',
        });
        seeded.push({ ...c, id });
      }

      expect((await runImport(await exportArchive())).status).toBe('ready');

      for (const c of seeded) {
        const { has_thumbnail } = await attachmentRow(c.id);
        expect({ format: c.name, thumb: has_thumbnail }).toEqual({
          format: c.name,
          thumb: c.thumb,
        });
      }
    });

    it('AC-365, AC-364, AC-710, AC-439, AC-440: a rendered invoice PDF returns byte-equal as the document of its invoice: locked, numbered, off the attachment list', async () => {
      const readPdf = async (invoiceId: string): Promise<Buffer> => {
        const res = await authGet(ownerToken, `/api/invoices/${invoiceId}/pdf`);
        expect(res.statusCode).toBe(200);
        return res.rawPayload as Buffer;
      };
      const invoice = await issueInvoice(ownerToken);
      const source = await readPdf(invoice.id);
      const archive = await exportArchive();

      const startedAt = Date.now();
      const send = vi.spyOn(S3Client.prototype, 'send');
      let puts: PutObjectCommand[];
      try {
        expect((await jobEnd(await importOverHttp(archive))).status).toBe('ready');
        puts = send.mock.calls
          .map(([command]) => command as unknown)
          .filter((command) => command instanceof PutObjectCommand);
      } finally {
        send.mockRestore();
      }
      const endedAt = Date.now();

      const row = await attachmentRow(invoice.descriptorId);
      expect(await expectSelfDescribing(row.original_key, row.wrapped_dek)).toMatchObject({
        [META_INVOICE_NUMBER]: invoice.number,
      });
      const put = puts.find(({ input }) => input.Key?.endsWith(row.original_key));
      expect(put!.input.ObjectLockMode).toBe('COMPLIANCE');
      const lockedUntil = put!.input.ObjectLockRetainUntilDate!.getTime();
      expect(lockedUntil).toBeGreaterThanOrEqual(startedAt + INVOICE_LOCK_DAYS * 86_400_000);
      expect(lockedUntil).toBeLessThanOrEqual(endedAt + INVOICE_LOCK_DAYS * 86_400_000);

      ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
      expect((await readPdf(invoice.id)).equals(source)).toBe(true);
      const list = await authGet(ownerToken, `/api/projects/${invoice.projectId}/attachments`);
      expect(list.statusCode).toBe(200);
      expect(list.json().data).toEqual([]);
    });

    it('AC-332, AC-624, AC-862: a ready import has one audit entry, none per record, and signals storage and attachments once, at its end', async () => {
      await seedReadyAttachment({ plaintext: crypto.randomBytes(512), fileName: 'e.pdf' });

      const result = await runImport(await exportArchive());

      expect(result.status).toBe('ready');
      expect(await auditActions(result.id)).toEqual(['import_restored: data_import']);
      expectSignalledAtEnd(result.events);
    });
  });

  it('AC-911, AC-907: an archive that names files as missing restores the rest and lists them; the next export still names the invoice PDF', async () => {
    const { id: invoiceId, descriptorId, number } = await issueInvoice(ownerToken);
    const lost = await seedReadyAttachment({
      plaintext: crypto.randomBytes(64),
      fileName: 'a.pdf',
    });
    const kept = await seedReadyAttachment({
      plaintext: crypto.randomBytes(64),
      fileName: 'b.pdf',
    });
    await db.execute(sql`
      UPDATE attachments SET original_key = original_key || '.gone'
      WHERE id IN (${lost.id}, ${descriptorId})`);
    const nameOf = async (id: string) => {
      const { rows } = await db.execute(sql`
        SELECT a.filename AS "fileName", p.number || ' ' || p.title AS project
        FROM attachments a JOIN projects p ON p.id = a.project_id WHERE a.id = ${id}`);
      return rows[0] as { fileName: string; project: string };
    };
    const [pdf, file] = [await nameOf(descriptorId), await nameOf(lost.id)];
    expect(pdf.fileName).toContain(number);
    const missingOf = async (id: string) =>
      (await new DataExchangeJobService(db).get(id))!.missingFiles;

    const first = await runImport(await exportArchive());

    expect(first).toMatchObject({ status: 'ready', errorDetail: null });
    const listed = await missingOf(first.id);
    expect(listed).toHaveLength(2);
    expect(listed).toEqual(expect.arrayContaining([pdf, file]));
    const { rows } = await db.execute(sql`SELECT id FROM attachments`);
    expect(rows).toEqual([{ id: kept.id }]);

    // The deployment holds the invoice, but no row for its PDF.
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    expect((await authGet(ownerToken, `/api/invoices/${invoiceId}/pdf`)).statusCode).toBe(404);
    const second = await runImport(await exportArchive());
    expect(second.status).toBe('ready');
    expect(await missingOf(second.id)).toEqual([pdf]);
  });

  /** The audit entries (action and the system's reason) since the job began, whatever they are about. */
  async function auditActions(jobId: string): Promise<string[]> {
    const { rows } = await db.execute(sql`
      SELECT action, actor_reason FROM audit_log
      WHERE created_at >= (SELECT created_at FROM data_exchange_job WHERE id = ${jobId})`);
    return rows.map((r) => `${r.action as string}: ${r.actor_reason as string}`);
  }

  /** One storage and one attachment event, after the last one of the job. */
  function expectSignalledAtEnd(events: string[]): void {
    const jobEnded = events.lastIndexOf('event: data_exchange_job_changed');
    for (const event of ['event: storage_usage_changed', 'event: attachment_changed']) {
      expect(events.filter((e) => e === event)).toHaveLength(1);
      expect(events.indexOf(event)).toBeGreaterThan(jobEnded);
    }
  }

  describe('refuses an invalid archive', () => {
    const PDF = 'eins.pdf';
    const OTHER = 'zwei.pdf';
    let archive: Buffer;
    /** A cancelled invoice and its Storno, each with a PDF. */
    let cancelled: { id: string; descriptorId: string };

    beforeAll(async () => {
      await reset();
      cancelled = await issueInvoice(ownerToken);
      const res = await authPost(ownerToken, `/api/invoices/${cancelled.id}/cancel`, {});
      expect(res.statusCode).toBe(200);
      await seedReadyAttachment({ plaintext: crypto.randomBytes(512), fileName: PDF });
      await seedReadyAttachment({ plaintext: crypto.randomBytes(512), fileName: OTHER });
      archive = await exportArchive();
    });

    beforeEach(async () => {
      // The archive does not hold it, so a restore would show.
      await db.execute(sql`INSERT INTO customers (name) VALUES ('Nur im Ziel')`);
    });

    /** `bytes` must end the import as failed and change nothing. */
    async function expectRefused(bytes: Buffer) {
      const before = await deployment();
      const result = await runImport(bytes);
      expect(result.status).toBe('failed');
      expect(await deployment()).toEqual(before);
      return result;
    }

    const attachment = ({ data }: OpenArchive, fileName: string) =>
      data.attachments.find((a) => a.fileName === fileName)!;
    const fileOf = (open: OpenArchive, fileName: string) =>
      open.files.find((f) => f.attachmentId === attachment(open, fileName).id)!;

    it('AC-593: half of an archive', async () => {
      const result = await expectRefused(archive.subarray(0, Math.floor(archive.length / 2)));
      expect(result.errorDetail).toBe(STRINGS.dataExchange.importValidationFailed);
    });

    it.each<[string, (open: OpenArchive) => void, string]>([
      [
        'an archive in another layout',
        ({ manifest }) => (manifest.manifestVersion = 1),
        'manifest version 1',
      ],
      [
        'data.json that does not match its hash',
        ({ files }) => (files.find((f) => f.zipPath === DATA)!.sha256 = '0'.repeat(64)),
        'SHA-256 mismatch',
      ],
      [
        'a file that does not match its hash',
        (open) => (open.entries[fileOf(open, PDF).zipPath] = new Uint8Array(512)),
        'SHA-256 mismatch',
      ],
      [
        'a listed file missing from the zip',
        (open) => delete open.entries[fileOf(open, PDF).zipPath],
        'missing listed file',
      ],
      [
        'an overview that does not match its hash',
        (open) => (open.entries['Übersicht.html'] = new Uint8Array(512)),
        'SHA-256 mismatch',
      ],
      [
        'a missing file of an unknown project',
        ({ missing }) =>
          missing.push({
            attachmentId: crypto.randomUUID(),
            projectId: crypto.randomUUID(),
            fileName: 'x.pdf',
          }),
        'references project',
      ],
      [
        'an attachment without a listed file',
        (open) => (open.files = open.files.filter((f) => f !== fileOf(open, PDF))),
        'no manifest entry',
      ],
      [
        'two attachments sharing one file',
        (open) => {
          const { zipPath, sha256: hash } = fileOf(open, PDF);
          Object.assign(fileOf(open, OTHER), { zipPath, sha256: hash });
        },
        'duplicate zipPath',
      ],
      [
        'an attachment listed twice (#886)',
        (open) => open.data.attachments.push({ ...attachment(open, PDF) }),
        'duplicate attachment id',
      ],
      [
        'an attachment of a missing project',
        (open) => (attachment(open, PDF).projectId = crypto.randomUUID()),
        'references project',
      ],
      [
        'an attachment by a missing user (#879)',
        (open) => (attachment(open, PDF).createdBy = crypto.randomUUID()),
        'references user',
      ],
      [
        'an attachment of an unknown kind',
        (open) => Object.assign(attachment(open, PDF), { kind: 'video' }),
        'invalid enum value',
      ],
      [
        'an attachment with an unknown label',
        (open) => (attachment(open, PDF).label = 'unbekannt'),
        'invalid enum value',
      ],
      [
        'an attachment of an unknown MIME type',
        (open) => (attachment(open, PDF).mimeType = 'application/x-unbekannt'),
        'invalid enum value',
      ],
      [
        'an attachment whose file name holds a path',
        (open) => (attachment(open, PDF).fileName = '../../etc/passwd'),
        'unsafe fileName',
      ],
      [
        'a cancelled invoice whose PDF is missing, unnamed (#879)',
        (open) => dropAttachment(open, cancelled.descriptorId),
        'references PDF attachment',
      ],
      [
        'an issued invoice that names no PDF (#879)',
        ({ data }) =>
          (data.invoices.find((i) => i.status === 'issued')!.renderedPdfBinaryDescriptorId = null),
        'has no PDF',
      ],
    ])('AC-593: %s', async (_label, change, cause) => {
      const result = await expectRefused(edit(archive, change));
      expect(result.errorDetail).toBe(STRINGS.dataExchange.importValidationFailed);
      expect(result.cause).toContain(cause);
    });

    // The reason names the place, so the archive can be repaired
    // (docs/ops/backup/troubleshooting.md).
    it.each<[string, (data: Envelope) => void]>([
      [
        'customers[0].createdBy',
        ({ customers }) => (customers[0]!.createdBy = crypto.randomUUID()),
      ],
      [
        'customers[0].address',
        ({ customers }) =>
          (customers[0]!.address = { street: 'Hauptstr. 1', zip: '', city: 'Köln' }),
      ],
    ])('#887: the failure reason names %s', async (path, change) => {
      const result = await expectRefused(edit(archive, ({ data }) => void change(data)));
      expect(result.errorDetail).toContain(path);
    });

    it('AC-809: an unexpected error shows no technical cause', async () => {
      const restore = vi
        .spyOn(ImportService.prototype, 'import')
        .mockRejectedValueOnce(new Error('relation "users" at /srv/app/dist/server.js'));
      try {
        expect((await expectRefused(archive)).errorDetail).toBe(
          STRINGS.dataExchange.failedInternal,
        );
      } finally {
        restore.mockRestore();
      }
    });
  });

  it('AC-595, AC-810: an import that cannot store every attachment fails, says the earlier data is replaced, logs the cause and signals what it changed', async () => {
    await seedReadyAttachment({ plaintext: crypto.randomBytes(512), fileName: 'h.pdf' });
    await seedReadyAttachment({ plaintext: crypto.randomBytes(512), fileName: 'i.pdf' });

    const result = await runImport(await exportArchive(), storageFailingFrom(2));

    expect(result).toMatchObject({
      status: 'failed',
      errorDetail: STRINGS.dataExchange.importIncomplete,
    });
    expect(result.cause).toContain('storage down');
    expect((await deployment()).attachments).toHaveLength(1);
    expectSignalledAtEnd(result.events);
  });

  it('AC-597, AC-598: the import ends every session and still completes; signing in again shows the same job', async () => {
    await seedReadyAttachment({ plaintext: crypto.randomBytes(256), fileName: 'c.pdf' });
    const archive = await exportArchive();
    const officeToken = await login(SEED_USERS.office.username, SEED_DEFAULT_PASSWORD);

    const id = await importOverHttp(archive);

    expect((await jobEnd(id)).status).toBe('ready');

    for (const token of [ownerToken, officeToken]) {
      expect((await authGet(token, '/api/projects')).statusCode).toBe(401);
    }
    const again = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    const latest = await authGet(again, '/api/import-jobs');
    expect(latest.json()).toMatchObject({ job: { id, status: 'ready' } });
  });

  it.each(['ready', 'failed'])(
    'AC-589: the archive of a %s import is deleted once the TTL has passed since it ended',
    async (end) => {
      const archive = end === 'ready' ? await exportArchive() : crypto.randomBytes(512);
      const { id, status, stagedPath } = await runImport(archive);
      expect(status).toBe(end);
      const endedMinutesAgo = (minutes: number) =>
        db.execute(sql`
          UPDATE data_exchange_job
          SET finished_at = ${new Date(Date.now() - minutes * 60_000).toISOString()}
          WHERE id = ${id}`);
      const sweep = () =>
        runTakeoutStagingReaper({
          db,
          storage,
          stagingDir: getEnv().TAKEOUT_STAGING_DIR,
          logger: { info: vi.fn(), error: vi.fn() },
          ttlMinutes: TTL_MINUTES,
        });

      await endedMinutesAgo(TTL_MINUTES - 60);
      await sweep();
      expect(existsSync(stagedPath)).toBe(true);

      await endedMinutesAgo(TTL_MINUTES + 60);
      await sweep();
      expect(existsSync(stagedPath)).toBe(false);
    },
  );

  it('AC-590: a new import deletes the archive of an earlier one that succeeded', async () => {
    const archive = await exportArchive();
    const { status, stagedPath } = await runImport(archive);
    expect(status).toBe('ready');
    expect(existsSync(stagedPath)).toBe(true);

    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    await jobEnd(await importOverHttp(archive));

    expect(existsSync(stagedPath)).toBe(false);
  });
});
