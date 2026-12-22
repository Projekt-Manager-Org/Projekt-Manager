/**
 * Integration tests: the archive an export builds — its files, its manifest
 * (AC-583, data-model.md §5.8) and its completeness (AC-585). `data.json`
 * itself: `data-exchange-export-envelope.test.ts`.
 *
 * The build decrypts every attachment, so a fixture needs a real ciphertext
 * object in storage and a real wrapped DEK on its row; `seedReadyAttachment`
 * makes both.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { sql } from 'drizzle-orm';
import { unzipSync } from 'fflate';
import crypto from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

import { startApp, stopApp, login, authGet, authPost } from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { createDatabase, type Database } from '../db/connection.js';
import { type StorageClient, type AttachmentStorageClient } from '../storage/client.js';
import { createStorageClientFromEnv } from '../storage/fromEnv.js';
import { KeyEnvelopeService } from '../services/KeyEnvelopeService.js';
import { buildExportArchive } from '../services/takeout-export-builder.js';
import { stagedArtifactPath } from '../services/takeout-staging.js';
import type { ServiceLogger } from '../services/Logger.js';
import { getEnv } from '../config/env.js';
import type { AuthUser } from '../middleware/auth.js';
import { TEST_OBJECT_ENVELOPE } from '../../test/fixtures/objectEnvelope.js';
import { STRINGS } from '../../config/strings.js';

// ---------------------------------------------------------------------
// Job row wire shape — the subset this file reads (camelCase, §5.18).
// ---------------------------------------------------------------------
interface ExportJobRow {
  id: string;
  status: 'pending' | 'running' | 'ready' | 'failed';
  errorDetail: string | null;
  archiveAvailable: boolean;
}

// ---------------------------------------------------------------------
// Manifest wire shape — data-model.md §5.8 / AC-583.
// ---------------------------------------------------------------------
interface ManifestFile {
  zipPath: string;
  sizeBytes: number;
  sha256: string;
  attachmentId?: string;
}
interface Manifest {
  manifestVersion: number;
  exportedAt: string;
  totalFiles: number;
  totalBytes: number;
  files: ManifestFile[];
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
): Promise<{ entries: Map<string, Buffer>; manifest: Manifest }> {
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

  const manifestBuf = entries.get('manifest.json');
  if (!manifestBuf) throw new Error('manifest.json missing from archive');
  const manifest = JSON.parse(manifestBuf.toString('utf-8')) as Manifest;
  return { entries, manifest };
}

function sha256Hex(bytes: Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

/** The attachment ids `data.json` lists. */
function envelopeAttachmentIds(entries: Map<string, Buffer>): string[] {
  const envelope = JSON.parse(entries.get('data.json')!.toString('utf-8')) as {
    attachments: { id: string }[];
  };
  return envelope.attachments.map((a) => a.id);
}

/** Holds `/` and `"`, which the file-name rules forbid in a path component. */
const PROJECT_TITLE = 'Hof / "Süd"';

describe('Export archive', () => {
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
   * `wrappedDek` is replaced with bytes that fail to unwrap (AC-585).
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

  beforeAll(async () => {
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
  });

  beforeEach(async () => {
    // Reset attachment rows + any prior export job so each arm seeds a
    // deterministic set and re-creates a single active job.
    await db.execute(sql`DELETE FROM attachments`);
    await db.execute(sql`DELETE FROM data_exchange_job`);
  });

  it('AC-583: holds data.json, a manifest describing every file, and each attachment as uploaded', async () => {
    const plain = { short: crypto.randomBytes(321), long: crypto.randomBytes(654) };
    const short = await seedReadyAttachment({ plaintext: plain.short, fileName: 'angebot.pdf' });
    // `<attachment-id>-<dateiname>` of this one is over the 255-character limit.
    const long = await seedReadyAttachment({
      plaintext: plain.long,
      fileName: `${'l'.repeat(251)}.pdf`,
    });

    const { entries, manifest } = await buildAndUnzip(ownerToken);

    // The project title carries characters the file-name rules forbid.
    const folder = `attachments/${projectNumber}-Hof _ _Süd_`;
    const shortPath = `${folder}/${short.id}-angebot.pdf`;
    const longPath = [...entries.keys()].find((name) => name.includes(long.id))!;
    expect(longPath.startsWith(`${folder}/${long.id}-`)).toBe(true);
    expect(longPath.slice(folder.length + 1).length).toBeLessThanOrEqual(255);

    expect([...entries.keys()].sort()).toEqual(
      ['data.json', 'manifest.json', shortPath, longPath].sort(),
    );
    expect(entries.get(shortPath)!.equals(plain.short)).toBe(true);
    expect(entries.get(longPath)!.equals(plain.long)).toBe(true);

    const listed = (zipPath: string, attachmentId?: string): ManifestFile => ({
      zipPath,
      sizeBytes: entries.get(zipPath)!.length,
      sha256: sha256Hex(entries.get(zipPath)!),
      ...(attachmentId ? { attachmentId } : {}),
    });
    const { files, exportedAt, ...totals } = manifest;
    expect(files[0]).toEqual(listed('data.json'));
    expect(files.slice(1)).toHaveLength(2);
    expect(files.slice(1)).toEqual(
      expect.arrayContaining([listed(shortPath, short.id), listed(longPath, long.id)]),
    );
    expect(totals).toEqual({
      manifestVersion: 1,
      totalFiles: 3,
      totalBytes: entries.get('data.json')!.length + 321 + 654,
    });
    expect(new Date(exportedAt).toISOString()).toBe(exportedAt);
    expect(envelopeAttachmentIds(entries).sort()).toEqual([short.id, long.id].sort());
  });

  it('AC-585, AC-810: an unreadable attachment fails the export, named by file and project and logged with its cause; no archive is offered or left behind (ARCHITECTURE.md § Directory Notes)', async () => {
    await seedReadyAttachment({ plaintext: crypto.randomBytes(512), fileName: 'good.pdf' });
    const bad = await seedReadyAttachment({
      plaintext: crypto.randomBytes(512),
      fileName: 'bad.pdf',
      corruptDek: true,
    });

    const created = await authPost(ownerToken, '/api/export-jobs');
    expect(created.statusCode).toBe(201);
    const failed = await pollUntilTerminal(ownerToken, (created.json() as ExportJobRow).id);

    expect(failed).toMatchObject({
      status: 'failed',
      archiveAvailable: false,
      errorDetail: STRINGS.dataExchange.exportAttachmentUnreadable(
        'bad.pdf',
        `${projectNumber} ${PROJECT_TITLE}`,
      ),
    });
    const download = await authGet(ownerToken, `/api/export-jobs/${failed.id}/download`);
    expect(download.statusCode).toBe(409);
    expect(download.json().code).toBe('EXPORT_JOB_NOT_READY');

    // Its deletion follows the change to `failed`.
    const partial = stagedArtifactPath(getEnv().TAKEOUT_STAGING_DIR, 'export', failed.id);
    await expect.poll(() => existsSync(partial)).toBe(false);

    // The technical cause names the row.
    const line = logLines
      .map((l) => JSON.parse(l) as { event?: string; jobId?: string; error_hint?: string })
      .find((l) => l.event === 'takeout-export-build-failed' && l.jobId === failed.id);
    expect(line?.error_hint).toContain(bad.id);
  });

  // The import refuses an archive whose files and `data.json` disagree. The
  // window is too short to hit over HTTP, so the build gets a database whose
  // `transaction` finishes an upload right after the snapshot commits.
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

    const result = await buildExportArchive({
      db: racingDb,
      storage: storage as AttachmentStorageClient,
      logger: { info: () => {}, error: () => {} } as unknown as ServiceLogger,
      caller,
      binaryAgeRecipient: recipient,
      binaryAgeIdentityPath: process.env.BINARY_AGE_IDENTITY_PATH!,
      stagingDir: getEnv().TAKEOUT_STAGING_DIR,
      jobId: crypto.randomUUID(),
      onProgress: async () => {},
    });

    expect(racedId, 'the race window never opened — the proxy did not fire').not.toBe('');
    const decoded = unzipSync(new Uint8Array(await readFile(result.archiveRef)));
    const entries = new Map<string, Buffer>();
    for (const [name, bytes] of Object.entries(decoded)) entries.set(name, Buffer.from(bytes));
    const manifest = JSON.parse(entries.get('manifest.json')!.toString('utf-8')) as Manifest;

    expect(envelopeAttachmentIds(entries)).toEqual([original.id]);
    expect(manifest.files.map((f) => f.attachmentId)).toEqual([undefined, original.id]);
  });
});
