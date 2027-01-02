/**
 * Integration tests: the archive an export builds — its files, its manifest
 * (AC-583, data-model.md §5.8) and what it says it lacks (AC-907). `data.json`
 * itself: `data-exchange-export-envelope.test.ts`; the overview page:
 * `services/__tests__/export-overview.test.ts`.
 *
 * The build decrypts every attachment, so a fixture needs a real ciphertext
 * object in storage and a real wrapped DEK on its row; `seedReadyAttachment`
 * makes both.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { unzipSync } from 'fflate';
import crypto from 'node:crypto';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { readFile, symlink } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  startApp,
  stopApp,
  login,
  authGet,
  authPost,
  expectedVersion,
  projectIdsInStatus,
} from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { createDatabase, type Database } from '../db/connection.js';
import { type StorageClient, type AttachmentStorageClient } from '../storage/client.js';
import { createStorageClientFromEnv } from '../storage/fromEnv.js';
import { KeyEnvelopeService } from '../services/KeyEnvelopeService.js';
import {
  buildExportArchive,
  type BuildExportArchiveDeps,
} from '../services/takeout-export-builder.js';
import { stagedArtifactPath } from '../services/takeout-staging.js';
import type { ServiceLogger } from '../services/Logger.js';
import { getEnv } from '../config/env.js';
import { ATTACHMENT_CONFIG } from '../../config/attachmentConfig.js';
import type { AuthUser } from '../middleware/auth.js';
import { TEST_OBJECT_ENVELOPE } from '../../test/fixtures/objectEnvelope.js';
import type { MissingFile } from '../../domain/dataExchange.js';
import type { Manifest, ManifestFileEntry } from '../services/takeout-archive-layout.js';

/** The export's wait for the storage passes at once, on the clock only. */
vi.mock('node:timers/promises', () => ({
  setTimeout: vi.fn(async (ms: number) => void vi.setSystemTime(Date.now() + ms)),
}));

// ---------------------------------------------------------------------
// Job row wire shape — the subset this file reads (camelCase, §5.18).
// ---------------------------------------------------------------------
interface ExportJobRow {
  id: string;
  status: 'pending' | 'running' | 'ready' | 'failed';
  errorDetail: string | null;
  archiveAvailable: boolean;
  filesTotal: number;
  filesDone: number;
  missingFiles: MissingFile[];
}

const POLL_TIMEOUT_MS = 10_000;
const POLL_INTERVAL_MS = 100;

async function pollUntilTerminal(token: string, jobId: string): Promise<ExportJobRow> {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  let last: ExportJobRow | null = null;
  while (Date.now() < deadline) {
    const res = await authGet(token, `/api/export-jobs/${jobId}`);
    expect(res.statusCode).toBe(200);
    last = res.json() as ExportJobRow;
    if (last.status === 'ready' || last.status === 'failed') return last;
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
  throw new Error(
    `export job ${jobId} did not reach a terminal status within ${POLL_TIMEOUT_MS}ms ` +
      `(last status: ${last?.status ?? 'unknown'})`,
  );
}

/** Drive a job to `ready` and return the unzipped (entry → bytes) map + parsed manifest. */
async function buildAndUnzip(
  token: string,
): Promise<{ entries: Map<string, Buffer>; manifest: Manifest; job: ExportJobRow }> {
  const created = await authPost(token, '/api/export-jobs');
  expect(created.statusCode).toBe(201);
  const job = await pollUntilTerminal(token, (created.json() as ExportJobRow).id);
  expect(job.status).toBe('ready');

  const dl = await authGet(token, `/api/export-jobs/${job.id}/download`);
  expect(dl.statusCode).toBe(200);
  expect(dl.headers['content-type']).toContain('application/zip');

  const decoded = unzipSync(new Uint8Array(dl.rawPayload as Buffer));
  const entries = new Map<string, Buffer>();
  for (const [name, bytes] of Object.entries(decoded)) {
    entries.set(name, Buffer.from(bytes));
  }

  const manifestBuf = entries.get('Technik/manifest.json');
  if (!manifestBuf) throw new Error('manifest missing from archive');
  const manifest = JSON.parse(manifestBuf.toString('utf-8')) as Manifest;
  return { entries, manifest, job };
}

function sha256Hex(bytes: Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

/** The attachment ids `data.json` lists. */
function envelopeAttachmentIds(entries: Map<string, Buffer>): string[] {
  const envelope = JSON.parse(entries.get('Technik/data.json')!.toString('utf-8')) as {
    attachments: { id: string }[];
  };
  return envelope.attachments.map((a) => a.id);
}

/** Holds `/` and `"`, which Windows forbids in a name. */
const PROJECT_TITLE = 'Hof / "Süd"';

const APP_VERSION = '0123456789abcdef0123456789abcdef01234567';

describe('Export archive', () => {
  let previousVersion: string | undefined;
  let db: Database;
  let pool: import('pg').Pool;
  let storage: StorageClient;
  let identity: string;
  let recipient: string;
  let caller: AuthUser;
  let ownerToken: string;
  let projectId: string;
  let projectNumber: string;
  /** The app's operational log lines, raw JSON (AC-810). */
  const logLines: string[] = [];

  /**
   * Seed one `status='ready'` attachment with REAL backing ciphertext.
   * Returns the row id, the original plaintext (for byte-equality), and
   * the row's filename. When `corruptDek` is set the persisted
   * `wrappedDek` is replaced with bytes that fail to unwrap (AC-907).
   */
  async function seedReadyAttachment(opts: {
    plaintext: Buffer;
    fileName: string;
    mimeType?: string;
    corruptDek?: boolean;
  }): Promise<{ id: string; plaintext: Buffer; fileName: string }> {
    const id = crypto.randomUUID();
    const dek = crypto.randomBytes(32);
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', dek, nonce);
    const body = Buffer.concat([cipher.update(opts.plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    const ciphertext = Buffer.concat([nonce, body, tag]); // nonce(12)||ct||tag(16)

    const originalKey = `attachments/${projectId}/${id}.orig`;

    let wrapped: string;
    if (opts.corruptDek) {
      // A structurally-bogus envelope: random bytes that are not a valid
      // age envelope, so the build's unwrap throws.
      // Non-null so the `ready`-row CHECK (must carry a wrapped DEK) holds.
      wrapped = crypto.randomBytes(192).toString('base64');
    } else {
      const svc = new KeyEnvelopeService({ recipient, identity });
      try {
        wrapped = Buffer.from(await svc.wrap(dek)).toString('base64');
      } finally {
        svc.close();
      }
    }
    // The object carries the row's envelope; a corrupt one is no age
    // envelope, so its object gets a shape-valid placeholder header.
    const stored = await storage.upload(
      originalKey,
      ciphertext,
      'application/octet-stream',
      opts.corruptDek ? TEST_OBJECT_ENVELOPE : { wrappedDek: wrapped },
    );

    await db.execute(sql`
      INSERT INTO attachments
        (id, project_id, status, kind, label, filename, mime_type, size_bytes,
         ciphertext_size_bytes, original_key, has_thumbnail,
         wrapped_dek, wrapped_dek_version)
      VALUES (${id}, ${projectId}, 'ready', 'binary', 'sonstiges',
              ${opts.fileName}, ${opts.mimeType ?? 'application/pdf'},
              ${opts.plaintext.length}, ${stored.sizeBytes},
              ${originalKey}, FALSE, ${wrapped}, 2)
    `);
    return { id, plaintext: opts.plaintext, fileName: opts.fileName };
  }

  /** Build an archive past the job, with the given parts replaced. */
  function build(over: Partial<BuildExportArchiveDeps>) {
    return buildExportArchive({
      db,
      storage: storage as AttachmentStorageClient,
      logger: { info: () => {}, error: () => {} } as unknown as ServiceLogger,
      caller,
      binaryAgeRecipient: recipient,
      binaryAgeIdentityPath: process.env.BINARY_AGE_IDENTITY_PATH!,
      stagingDir: getEnv().TAKEOUT_STAGING_DIR,
      jobId: crypto.randomUUID(),
      appVersion: null,
      onProgress: async () => {},
      ...over,
    });
  }

  beforeAll(async () => {
    previousVersion = process.env.GIT_SHA;
    process.env.GIT_SHA = APP_VERSION;
    await startApp({ logStream: { write: (line) => void logLines.push(line) } });
    const conn = createDatabase();
    db = conn.db;
    pool = conn.pool;
    await pool.query('SELECT 1');

    const env = getEnv();
    storage = createStorageClientFromEnv(env);

    recipient = process.env.BINARY_AGE_RECIPIENT!;
    const identityPath = process.env.BINARY_AGE_IDENTITY_PATH;
    if (!recipient || !identityPath) {
      throw new Error(
        'BINARY_AGE_RECIPIENT / BINARY_AGE_IDENTITY_PATH unset — per-fork ' +
          'identity is provisioned in src/test/integration-setup.ts',
      );
    }
    identity = readFileSync(identityPath, 'utf-8').trim();

    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);

    // Unscoped caller for the direct `buildExportArchive` arm (the
    // upload-race test) — threaded to ExportService's scope tripwire.
    const ownerRow = (
      await db.execute(
        sql`SELECT id, display_name FROM users WHERE username = ${SEED_USERS.owner.username}`,
      )
    ).rows[0] as { id: string; display_name: string };
    caller = {
      id: ownerRow.id,
      username: SEED_USERS.owner.username,
      displayName: ownerRow.display_name,
      roles: ['owner'],
      email: null,
      themePreference: 'system',
      pushMuted: false,
    };

    const project = (
      await db.execute(sql`
        UPDATE projects SET title = ${PROJECT_TITLE}
        WHERE id = (SELECT id FROM projects WHERE NOT deleted ORDER BY id LIMIT 1)
        RETURNING id, number`)
    ).rows[0] as { id: string; number: string };
    projectId = project.id;
    projectNumber = project.number;
  });

  afterAll(async () => {
    await stopApp();
    await pool.end();
    if (previousVersion === undefined) delete process.env.GIT_SHA;
    else process.env.GIT_SHA = previousVersion;
  });

  beforeEach(async () => {
    // Reset attachment rows + any prior export job so each arm seeds a
    // deterministic set and re-creates a single active job.
    await db.execute(sql`DELETE FROM attachments`);
    await db.execute(sql`DELETE FROM data_exchange_job`);
    // The issued invoices went with their PDFs: the export would name those as
    // missing. Past the delete guard on purpose
    // (docs/ops/remove-protected-data.md).
    await db.transaction(async (tx) => {
      await tx.execute(sql`ALTER TABLE invoices DISABLE TRIGGER invoices_block_delete`);
      await tx.execute(sql`DELETE FROM invoices WHERE status <> 'draft'`);
      await tx.execute(sql`ALTER TABLE invoices ENABLE TRIGGER invoices_block_delete`);
    });
  });

  afterEach(() => void vi.useRealTimers());

  it('AC-583, AC-909: holds the overview, data.json, a manifest describing every file, and each attachment as uploaded', async () => {
    // The second is decrypted in several steps (`decryptInPlace`).
    const plain = { first: crypto.randomBytes(321), second: crypto.randomBytes(200_000) };
    // Phones name photos alike; letter case does not tell files apart on Windows.
    const first = await seedReadyAttachment({ plaintext: plain.first, fileName: 'image.pdf' });
    const second = await seedReadyAttachment({ plaintext: plain.second, fileName: 'Image.PDF' });

    const { entries, manifest, job } = await buildAndUnzip(ownerToken);

    const folder = `Projekte/${projectNumber} Hof Süd`;
    const [firstPath, secondPath] = [`${folder}/image.pdf`, `${folder}/Image (2).PDF`];
    const [overviewPath, dataPath] = ['Übersicht.html', 'Technik/data.json'];
    expect([...entries.keys()].sort()).toEqual(
      ['Technik/manifest.json', overviewPath, dataPath, firstPath, secondPath].sort(),
    );
    expect(entries.get(firstPath)!.equals(plain.first)).toBe(true);
    expect(entries.get(secondPath)!.equals(plain.second)).toBe(true);
    const overview = entries.get(overviewPath)!.toString('utf-8');
    expect(overview).toContain(encodeURIComponent('Image (2).PDF'));
    expect(overview).not.toContain('In diesem Export fehl');

    const listed = (zipPath: string, attachmentId?: string): ManifestFileEntry => ({
      zipPath,
      sizeBytes: entries.get(zipPath)!.length,
      sha256: sha256Hex(entries.get(zipPath)!),
      ...(attachmentId ? { attachmentId } : {}),
    });
    const { files, exportedAt, ...rest } = manifest;
    expect(files).toHaveLength(4);
    expect(files).toEqual(
      expect.arrayContaining([
        listed(overviewPath),
        listed(dataPath),
        listed(firstPath, first.id),
        listed(secondPath, second.id),
      ]),
    );
    expect(rest).toEqual({
      manifestVersion: 2,
      appVersion: APP_VERSION,
      totalFiles: 4,
      totalBytes: files.reduce((sum, f) => sum + f.sizeBytes, 0),
      missing: [],
    });
    expect(new Date(exportedAt).toISOString()).toBe(exportedAt);
    expect(envelopeAttachmentIds(entries).sort()).toEqual([first.id, second.id].sort());
    expect(job.missingFiles).toEqual([]);
  });

  it('AC-583: the overview shows every customer, project, worker, message, invoice and file of the database', async () => {
    const created = async (url: string, body: Record<string, unknown>) => {
      const res = await authPost(ownerToken, url, body);
      expect(res.statusCode).toBe(201);
      return (res.json() as { id: string }).id;
    };
    await created('/api/customers', { name: 'Noch ohne "Projekt" & Söhne' });
    await created(`/api/projects/${projectId}/messages`, { text: 'Gerüst <steht>\nseit heute' });
    await seedReadyAttachment({ plaintext: crypto.randomBytes(64), fileName: 'Aufmaß & Plan.pdf' });
    // Someone without a message, whose name shows nowhere else.
    const assigned = await db.execute(sql`
      INSERT INTO project_workers (project_id, user_id)
      SELECT ${projectId}, id FROM users
      WHERE id NOT IN (SELECT created_by FROM project_messages WHERE created_by IS NOT NULL)
      LIMIT 1 RETURNING user_id`);
    expect(assigned.rows).toHaveLength(1);
    // A mistyped year must not stop the export.
    await db.execute(sql`
      UPDATE projects SET planned_start = '0026-05-01', planned_end = NULL WHERE id = ${projectId}`);
    const [billed] = await projectIdsInStatus(ownerToken, 'rechnung_faellig');
    const line = { description: 'Anstrich', quantity: 1, unit: 'm²', unitPrice: 100, taxRate: 19 };
    const draft = { projectId: billed, lines: [line], performanceDate: '2026-04-10' };
    const invoice = `/api/invoices/${await created('/api/invoices', draft)}`;
    const version = await expectedVersion(ownerToken, invoice);
    expect((await authPost(ownerToken, `${invoice}/issue`, version)).statusCode).toBe(200);

    const { entries, job } = await buildAndUnzip(ownerToken);
    expect(job.missingFiles).toEqual([]);
    const overview = entries.get('Übersicht.html')!.toString('utf-8');

    const { rows } = await db.execute(sql`
      SELECT 'customer' AS kind, name AS value FROM customers
      UNION ALL SELECT 'project', number FROM projects
      UNION ALL SELECT 'project title', title FROM projects
      UNION ALL SELECT 'worker', display_name FROM users
        WHERE id IN (SELECT user_id FROM project_workers)
      UNION ALL SELECT 'message', text FROM project_messages
      UNION ALL SELECT 'invoice', number FROM invoices WHERE status <> 'draft'
      UNION ALL SELECT 'file', filename FROM attachments WHERE id NOT IN
        (SELECT rendered_pdf_binary_descriptor_id FROM invoices WHERE status <> 'draft')`);
    const expected = rows as { kind: string; value: string }[];
    expect(new Set(expected.map((r) => r.kind)).size).toBe(7);
    expect(expected.filter((r) => !overview.includes(renderToStaticMarkup(r.value)))).toEqual([]);
    expect(overview).toContain('01.05.0026');
  });

  it('AC-907, AC-908, AC-909, AC-910: attachments that cannot be read are named as missing in the overview, the manifest and the job, and logged with their cause; the rest is exported', async () => {
    const good = await seedReadyAttachment({
      plaintext: crypto.randomBytes(512),
      fileName: 'good.pdf',
    });
    const badKey = await seedReadyAttachment({
      plaintext: crypto.randomBytes(512),
      fileName: 'bad-key.pdf',
      corruptDek: true,
    });
    const gone = await seedReadyAttachment({
      plaintext: crypto.randomBytes(512),
      fileName: 'gone.pdf',
    });
    await db.execute(sql`
      UPDATE attachments SET original_key = original_key || '.gone' WHERE id = ${gone.id}`);
    logLines.length = 0;

    const { entries, manifest, job } = await buildAndUnzip(ownerToken);

    expect(envelopeAttachmentIds(entries)).toEqual([good.id]);
    expect(manifest.files.flatMap((f) => f.attachmentId ?? [])).toEqual([good.id]);
    const missing = [badKey, gone].map(({ id, fileName }) => ({
      attachmentId: id,
      projectId,
      fileName,
    }));
    expect(manifest.missing).toHaveLength(2);
    expect(manifest.missing).toEqual(expect.arrayContaining(missing));

    const project = `${projectNumber} ${PROJECT_TITLE}`;
    expect(job).toMatchObject({ filesTotal: 3, filesDone: 1 });
    expect(job.missingFiles).toHaveLength(2);
    expect(job.missingFiles).toEqual(
      expect.arrayContaining([
        { fileName: 'bad-key.pdf', project },
        { fileName: 'gone.pdf', project },
      ]),
    );

    const overview = entries.get('Übersicht.html')!.toString('utf-8');
    expect(overview).toContain('In diesem Export fehlen 2 von 3 Dateien.');
    expect(overview).toContain('bad-key.pdf');
    expect(overview).toContain('gone.pdf');

    const logged = logLines
      .map((l) => JSON.parse(l) as { event?: string; attachment_id?: string; error_hint?: string })
      .filter((l) => l.event === 'takeout-export-row-failed');
    expect(logged.map((l) => l.attachment_id).sort()).toEqual([badKey.id, gone.id].sort());
    for (const line of logged) expect(line.error_hint).toBeTruthy();
  });

  /** The storage, each read taking `readMs`, and gone for `awayMs` from read number `goneAt` on. */
  function storageAway(goneAt: number, readMs: number, awayMs: number): AttachmentStorageClient {
    vi.setSystemTime(Date.now());
    let reads = 0;
    let backAt = 0;
    return {
      ...(storage as AttachmentStorageClient),
      download: async (key) => {
        reads += 1;
        if (reads === goneAt) backAt = Date.now() + awayMs;
        const away = Date.now() < backAt;
        vi.setSystemTime(Date.now() + readMs);
        if (away) throw new Error('Service unavailable, please try again later.');
        return storage.download(key);
      },
    };
  }

  const MINUTE_MS = 60_000;

  it.each([
    { when: 'in the middle', goneAt: 2, readMs: MINUTE_MS / 2, unreadAtFirst: 2 },
    { when: 'at the last file', goneAt: 4, readMs: 100, unreadAtFirst: 1 },
  ])(
    '#1608: an export holds every file although the storage is away for a minute $when',
    async ({ goneAt, readMs, unreadAtFirst }) => {
      const seeded: { id: string; plaintext: Buffer }[] = [];
      // One name, so that a changed order would show in the paths.
      for (let i = 0; i < 4; i++) {
        seeded.push(
          await seedReadyAttachment({ plaintext: crypto.randomBytes(64 + i), fileName: 'a.pdf' }),
        );
      }
      const frames: { filesDone: number; bytesDone: number; currentItem: string | null }[] = [];
      const logged: unknown[] = [];

      const result = await build({
        storage: storageAway(goneAt, readMs, MINUTE_MS),
        logger: { error: (line: unknown) => void logged.push(line) } as unknown as ServiceLogger,
        onProgress: async (frame) => void frames.push(frame),
      });

      expect(logged).toHaveLength(unreadAtFirst);
      const bytes = seeded.reduce((sum, { plaintext }) => sum + plaintext.length, 0);
      expect(result).toMatchObject({ filesTotal: 4, filesDone: 4, bytesDone: bytes });
      expect(result.missingFiles).toEqual([]);
      const entries = unzipSync(new Uint8Array(await readFile(result.archiveRef)));
      const manifest = JSON.parse(
        Buffer.from(entries['Technik/manifest.json']!).toString('utf-8'),
      ) as Manifest;
      expect(manifest.missing).toEqual([]);
      const pathOf = (id: string) => manifest.files.find((f) => f.attachmentId === id)?.zipPath;
      const folder = `Projekte/${projectNumber} Hof Süd`;
      expect(seeded.map(({ id }) => pathOf(id))).toEqual(
        ['a.pdf', 'a (2).pdf', 'a (3).pdf', 'a (4).pdf'].map((name) => `${folder}/${name}`),
      );
      for (const { id, plaintext } of seeded) {
        expect(plaintext.equals(entries[pathOf(id)!]!)).toBe(true);
      }
      expect(frames.map((f) => f.filesDone)).toEqual(
        frames.map((f) => f.filesDone).sort((a, b) => a - b),
      );
      expect(frames.at(-1)).toMatchObject({ filesDone: 4, bytesDone: bytes });
    },
  );

  it('#1608, AC-907: a file the storage does not give a second time either is named as missing once', async () => {
    const first = await seedReadyAttachment({
      plaintext: crypto.randomBytes(64),
      fileName: 'there.pdf',
    });
    const second = await seedReadyAttachment({
      plaintext: crypto.randomBytes(64),
      fileName: 'away.pdf',
    });

    const result = await build({
      storage: {
        ...(storage as AttachmentStorageClient),
        download: async (key) => {
          if (key.includes(second.id)) throw new Error('Service unavailable');
          return storage.download(key);
        },
      },
    });

    expect(result).toMatchObject({ filesTotal: 2, filesDone: 1, bytesDone: 64 });
    expect(result.missingFiles.map((f) => f.fileName)).toEqual(['away.pdf']);
    const entries = unzipSync(new Uint8Array(await readFile(result.archiveRef)));
    const manifest = JSON.parse(
      Buffer.from(entries['Technik/manifest.json']!).toString('utf-8'),
    ) as Manifest;
    expect(manifest.files.flatMap((f) => f.attachmentId ?? [])).toEqual([first.id]);
    expect(manifest.missing.map((m) => m.attachmentId)).toEqual([second.id]);
  });

  /** The storage, answering as `answer` decides; `underWay` holds the count of reads at the start of each. */
  function countedStorage(answer: (key: string, readNumber: number) => Promise<void>) {
    const underWay: number[] = [];
    let now = 0;
    const counted: AttachmentStorageClient = {
      ...(storage as AttachmentStorageClient),
      download: async (key) => {
        now += 1;
        const readNumber = underWay.push(now);
        try {
          await answer(key, readNumber);
          return await storage.download(key);
        } finally {
          now -= 1;
        }
      },
    };
    return { counted, underWay, readsNow: () => now };
  }

  const wait = (ms: number) => new Promise<void>((resolve) => void setTimeout(resolve, ms));

  async function seedFiles(count: number): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const plaintext = crypto.randomBytes(64 + i);
      ids.push((await seedReadyAttachment({ plaintext, fileName: `${i}.pdf` })).id);
    }
    return ids;
  }

  it('#1653: reads eight files at once, and the archive holds them in order', async () => {
    const ids = await seedFiles(12);
    const { counted, underWay } = countedStorage(async (key) => {
      await vi.waitFor(() => expect(underWay.length).toBeGreaterThanOrEqual(8));
      // The first file of all is the last to arrive.
      await wait(key.includes(ids[0]!) ? 300 : 50);
    });

    const result = await build({ storage: counted });

    expect(Math.max(...underWay)).toBe(8);
    const entries = unzipSync(new Uint8Array(await readFile(result.archiveRef)));
    const files = Object.keys(entries).filter((name) => name.startsWith('Projekte/'));
    expect(files.map((name) => name.split('/').at(-1))).toEqual(ids.map((_, i) => `${i}.pdf`));
  });

  it('#1653: reads at once no more than the largest video allowed', async () => {
    await seedFiles(5);
    await db.execute(
      sql`UPDATE attachments SET size_bytes = ${ATTACHMENT_CONFIG.videoCapBytes / 2}`,
    );
    const { counted, underWay } = countedStorage(() => wait(100));

    await build({ storage: counted });

    expect(Math.max(...underWay)).toBe(2);
  });

  it('#1653: while the storage is away, one file is tried at a time', async () => {
    await seedFiles(20);
    const { counted, underWay } = countedStorage(async (_key, readNumber) => {
      await wait(100);
      if (readNumber <= 12) throw new Error('Service unavailable');
    });

    const result = await build({ storage: counted });

    // The eight under way when it went away, then one by one up to the first that arrives.
    expect(underWay.slice(8, 13)).toEqual([1, 1, 1, 1, 1]);
    expect(Math.max(...underWay.slice(13))).toBeGreaterThan(1);
    expect(result.missingFiles).toEqual([]);
  });

  it('#1653: a full disk fails the export with no read left under way', async () => {
    const ids = await seedFiles(12);
    const { counted, underWay, readsNow } = countedStorage((key) =>
      wait(key.includes(ids[0]!) ? 0 : 300),
    );
    const jobId = crypto.randomUUID();
    const { TAKEOUT_STAGING_DIR: stagingDir } = getEnv();
    await symlink('/dev/full', stagedArtifactPath(stagingDir, jobId));

    await expect(build({ storage: counted, jobId })).rejects.toThrow('ENOSPC');

    expect(readsNow()).toBe(0);
    expect(underWay.length).toBeLessThan(12);
  });

  it('#1608: an export does not wait for files that cannot come back', async () => {
    vi.mocked(sleep).mockClear();
    const plaintext = crypto.randomBytes(64);
    await seedReadyAttachment({ plaintext, fileName: 'there.pdf' });
    const gone = await seedReadyAttachment({ plaintext, fileName: 'gone.pdf' });
    await db.execute(sql`
      UPDATE attachments SET original_key = original_key || '.gone' WHERE id = ${gone.id}`);
    await seedReadyAttachment({ plaintext, fileName: 'bad-key.pdf', corruptDek: true });

    const result = await build({});

    expect(result.missingFiles).toHaveLength(2);
    expect(sleep).not.toHaveBeenCalled();
  });

  // The state a lost storage key leaves (docs/ops/binary-key/recovery.md §4).
  it('data-model.md §5.8: names an invoice PDF whose record is gone as missing', async () => {
    const [billed] = await projectIdsInStatus(ownerToken, 'rechnung_faellig');
    const draft = await authPost(ownerToken, '/api/invoices', {
      projectId: billed,
      lines: [{ description: 'Anstrich', quantity: 1, unit: 'm²', unitPrice: 100, taxRate: 19 }],
      performanceDate: '2026-04-10',
    });
    expect(draft.statusCode).toBe(201);
    const url = `/api/invoices/${(draft.json() as { id: string }).id}`;
    const issued = await authPost(
      ownerToken,
      `${url}/issue`,
      await expectedVersion(ownerToken, url),
    );
    expect(issued.statusCode).toBe(200);
    const invoice = issued.json() as { number: string; renderedPdfBinaryDescriptorId: string };
    await db.execute(sql`DELETE FROM attachments`);

    const { entries, manifest, job } = await buildAndUnzip(ownerToken);

    expect(manifest.missing).toEqual([
      {
        attachmentId: invoice.renderedPdfBinaryDescriptorId,
        projectId: billed,
        fileName: expect.stringContaining(invoice.number) as string,
      },
    ]);
    expect(job.missingFiles.map((f) => f.fileName)).toEqual([manifest.missing[0]!.fileName]);
    expect(entries.get('Übersicht.html')!.toString('utf-8')).toContain(
      manifest.missing[0]!.fileName,
    );
  });

  it('#1540: progress shows the total although no file can be read', async () => {
    await seedReadyAttachment({ plaintext: crypto.randomBytes(64), fileName: 'gone.pdf' });
    await db.execute(sql`UPDATE attachments SET original_key = original_key || '.gone'`);
    const frames: { filesTotal: number; filesDone: number; currentItem: string | null }[] = [];

    await build({ onProgress: async (frame) => void frames.push(frame) });

    expect(frames[0]).toMatchObject({ filesTotal: 1, filesDone: 0, currentItem: 'gone.pdf' });
  });

  // The files and `data.json` must agree. The window is too short to hit over
  // HTTP, so the build gets a database whose `transaction` finishes an upload right after the snapshot commits.
  it('AC-583: an upload finishing after data.json is read is in neither data.json nor the files', async () => {
    const original = await seedReadyAttachment({
      plaintext: crypto.randomBytes(256),
      fileName: 'already-there.pdf',
    });
    let racedId = '';

    const racingDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'transaction') {
          return async (...args: unknown[]) => {
            const result = await (
              target.transaction as unknown as (...a: unknown[]) => Promise<unknown>
            )(...args);
            // Envelope snapshot has committed — another user's upload
            // completes right now.
            racedId = (
              await seedReadyAttachment({
                plaintext: crypto.randomBytes(256),
                fileName: 'landed-mid-build.pdf',
              })
            ).id;
            return result;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as Database;

    const result = await build({ db: racingDb });

    expect(racedId, 'the race window never opened — the proxy did not fire').not.toBe('');
    const decoded = unzipSync(new Uint8Array(await readFile(result.archiveRef)));
    const entries = new Map<string, Buffer>();
    for (const [name, bytes] of Object.entries(decoded)) entries.set(name, Buffer.from(bytes));
    const manifest = JSON.parse(
      entries.get('Technik/manifest.json')!.toString('utf-8'),
    ) as Manifest;

    expect(envelopeAttachmentIds(entries)).toEqual([original.id]);
    expect(manifest.files.flatMap((f) => f.attachmentId ?? [])).toEqual([original.id]);
    expect(manifest.missing).toEqual([]);
  });
});
