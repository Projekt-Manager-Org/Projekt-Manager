/**
 * Integration tests: the export job — permissions, download, conflicts, audit
 * entries, deletion of archives, restart and write faults
 * (verification.md §15.14, data-model.md §5.18). The archive itself:
 * `data-exchange-export-archive.test.ts`.
 *
 * `POST /api/export-jobs` starts the build in the background, and on the seed
 * it is done within milliseconds. A test that needs a `pending` job creates
 * the row through `DataExchangeJobService`.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import crypto from 'node:crypto';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import type pg from 'pg';

import { startApp, stopApp, getApp, login, authGet, authPost } from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { TEST_OWNER } from '../../test/data-exchange-helpers.js';
import { createDatabase, type Database } from '../db/connection.js';
import type { AttachmentStorageClient } from '../storage/client.js';
import { createStorageClientFromEnv } from '../storage/fromEnv.js';
import { getEnv } from '../config/env.js';
import { DATA_EXCHANGE_JOB_CHANGED } from '../../config/sseEvents.js';
import {
  reapAbandonedDataExchangeJobs,
  EVENT_DATA_EXCHANGE_BOOT_REAPER,
} from '../services/data-exchange-boot-reaper.js';
import { STRINGS } from '../../config/strings.js';
import { subscribe, unsubscribe } from '../sse/bus.js';
import { runExportBuild } from '../services/takeout-export-runner.js';
import { runTakeoutStagingReaper } from '../services/takeout-staging-reaper.js';
import { stagedArtifactPath } from '../services/takeout-staging.js';
import {
  DataExchangeJobService,
  type DataExchangeJob,
} from '../services/DataExchangeJobService.js';

interface ExportJobRow {
  id: string;
  status: 'pending' | 'running' | 'ready' | 'failed';
  archiveAvailable: boolean;
}

const TTL_MINUTES = 1440;
const POLL_TIMEOUT_MS = 10_000;
const POLL_INTERVAL_MS = 100;

/**
 * Poll `GET /api/export-jobs/:id` until the job reaches a terminal
 * status (`ready` or `failed`), then return the row.
 */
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

function storageClient(): AttachmentStorageClient {
  return createStorageClientFromEnv(getEnv());
}

function stagedPathOf(jobId: string): string {
  return stagedArtifactPath(getEnv().TAKEOUT_STAGING_DIR, 'export', jobId);
}

describe('Export job', { timeout: 30_000 }, () => {
  let db: Database;
  let pool: pg.Pool;
  let ownerToken: string;

  beforeAll(async () => {
    await startApp();
    ({ db, pool } = createDatabase());
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
  });

  afterAll(async () => {
    await stopApp();
    await pool.end();
  });

  beforeEach(async () => {
    await db.execute(sql`DELETE FROM data_exchange_job`);
    await db.execute(sql`DELETE FROM attachments`);
  });

  /** Start an export and wait until it is ready. */
  async function readyExport(): Promise<string> {
    const created = await authPost(ownerToken, '/api/export-jobs');
    expect(created.statusCode).toBe(201);
    const { id } = created.json() as ExportJobRow;
    expect((await pollUntilTerminal(ownerToken, id)).status).toBe('ready');
    return id;
  }

  function download(jobId: string, headers: Record<string, string> = {}) {
    return getApp().inject({
      method: 'GET',
      url: `/api/export-jobs/${jobId}/download`,
      headers: { cookie: `session=${ownerToken}`, ...headers },
    });
  }

  async function auditActions(jobId: string): Promise<string[]> {
    const res = await db.execute(
      sql`SELECT action FROM audit_log WHERE entity_type = 'data_import' AND entity_id = ${jobId}`,
    );
    return (res.rows as { action: string }[]).map((r) => r.action);
  }

  describe('access', () => {
    const operations = [
      ['POST', '/api/export-jobs'],
      ['GET', '/api/export-jobs'],
      ['GET', '/api/export-jobs/:id'],
      ['GET', '/api/export-jobs/:id/download'],
    ] as const;

    it.each(operations)(
      'AC-574: %s %s refuses a request without a session',
      async (method, url) => {
        const id = await readyExport();
        const res = await getApp().inject({ method, url: url.replace(':id', id) });
        expect(res.statusCode).toBe(401);
      },
    );

    it.each(operations)('AC-576: %s %s refuses a user without data:export', async (method, url) => {
      const id = await readyExport();
      const token = await login(SEED_USERS.bookkeeper.username, SEED_DEFAULT_PASSWORD);
      const res = await getApp().inject({
        method,
        url: url.replace(':id', id),
        headers: { cookie: `session=${token}` },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('NOT_PERMITTED');
      const { rows } = await db.execute(sql`SELECT id FROM data_exchange_job`);
      expect(rows).toEqual([{ id }]);
    });
  });

  // A browser resumes an interrupted download only against a strong
  // validator, asking for the rest with `Range` and `If-Range`.
  describe('AC-588: an interrupted download resumes where it stopped', () => {
    it('the download carries a strong ETag, stable per archive and distinct across archives', async () => {
      const first = await readyExport();
      const a = await download(first);
      const again = await download(first);
      const etag = a.headers.etag as string;
      expect(etag).toMatch(/^"[^"]+"$/); // strong: quoted, no W/ prefix
      expect(again.headers.etag).toBe(etag);

      const second = await readyExport();
      expect((await download(second)).headers.etag).not.toBe(etag);
    });

    it('a ranged GET whose If-Range matches returns 206 with the rest of the archive', async () => {
      const jobId = await readyExport();
      const full = await download(jobId);
      const fullBytes = full.rawPayload as Buffer;
      const start = Math.floor(fullBytes.length / 2);

      const rest = await download(jobId, {
        range: `bytes=${start}-`,
        'if-range': full.headers.etag as string,
      });
      expect(rest.statusCode).toBe(206);
      expect(rest.headers.etag).toBe(full.headers.etag);
      expect(rest.headers['content-range']).toBe(
        `bytes ${start}-${fullBytes.length - 1}/${fullBytes.length}`,
      );
      expect(Buffer.compare(rest.rawPayload as Buffer, fullBytes.subarray(start))).toBe(0);
    });

    it('a ranged GET whose If-Range does not match returns 200 with the whole archive', async () => {
      const other = await readyExport();
      const otherEtag = (await download(other)).headers.etag as string;
      const jobId = await readyExport();
      const fullBytes = (await download(jobId)).rawPayload as Buffer;

      // A stale validator, its weak form, or a date (none is ours) must
      // not splice another representation's bytes onto a partial file.
      const ours = (await download(jobId)).headers.etag as string;
      for (const ifRange of [otherEtag, `W/${ours}`, new Date().toUTCString()]) {
        const res = await download(jobId, { range: 'bytes=4-', 'if-range': ifRange });
        expect(res.statusCode, `If-Range: ${ifRange}`).toBe(200);
        expect(Buffer.compare(res.rawPayload as Buffer, fullBytes)).toBe(0);
      }
    });
  });

  it('#890: the export surfaces do not serve an import job or its uploaded archive', async () => {
    const jobs = new DataExchangeJobService(db);
    const job = await jobs.create('import', null);
    const stagingDir = getEnv().TAKEOUT_STAGING_DIR;
    const stagedPath = stagedArtifactPath(stagingDir, 'import', job.id);
    await mkdir(stagingDir, { recursive: true });
    await writeFile(stagedPath, Buffer.from('uploaded archive'));
    await db.execute(sql`
      UPDATE data_exchange_job
      SET status = 'ready', archive_ref = ${stagedPath}, finished_at = now()
      WHERE id = ${job.id}
    `);
    try {
      const download = await authGet(ownerToken, `/api/export-jobs/${job.id}/download`);
      expect(download.statusCode).toBe(404);
      expect(download.json().code).toBe('NOT_FOUND');
      const row = await authGet(ownerToken, `/api/export-jobs/${job.id}`);
      expect(row.statusCode).toBe(404);
    } finally {
      await rm(stagedPath, { force: true });
    }
  });

  it('AC-331: refuses a second export while one is in progress', async () => {
    const jobs = new DataExchangeJobService(db);
    const { id } = await jobs.create('export', null);
    for (const status of ['pending', 'running']) {
      if (status === 'running') await jobs.markRunning(id);
      const second = await authPost(ownerToken, '/api/export-jobs');
      expect(second.statusCode, status).toBe(409);
      expect(second.json().code).toBe('EXPORT_JOB_ACTIVE');
    }
    const { rows } = await db.execute(sql`SELECT id FROM data_exchange_job`);
    expect(rows).toEqual([{ id }]);
  });

  it('AC-331: an ended export does not block a new one', async () => {
    const jobs = new DataExchangeJobService(db);
    for (const end of ['ready', 'failed'] as const) {
      const { id } = await jobs.create('export', null);
      await db.execute(sql`UPDATE data_exchange_job SET status = ${end} WHERE id = ${id}`);
      expect((await readyExport()) === id, end).toBe(false);
      await db.execute(sql`DELETE FROM data_exchange_job`);
    }
  });

  it('AC-332: a finished export has exactly one audit entry', async () => {
    expect(await auditActions(await readyExport())).toEqual(['export_built']);
  });

  it('AC-589: the archive is deleted once the TTL has passed since the export ended', async () => {
    const id = await readyExport();
    const endedMinutesAgo = (minutes: number) =>
      db.execute(sql`
        UPDATE data_exchange_job
        SET finished_at = ${new Date(Date.now() - minutes * 60_000).toISOString()}
        WHERE id = ${id}`);
    const sweep = () =>
      runTakeoutStagingReaper({
        db,
        storage: storageClient(),
        stagingDir: getEnv().TAKEOUT_STAGING_DIR,
        logger: { info: vi.fn(), error: vi.fn() },
        ttlMinutes: TTL_MINUTES,
      });

    await endedMinutesAgo(TTL_MINUTES - 60);
    await sweep();
    expect(existsSync(stagedPathOf(id))).toBe(true);
    expect((await download(id)).statusCode).toBe(200);

    // An open Daten view learns of the deletion from this event (AC-823).
    const frames: string[] = [];
    const connection = { write: (chunk: string) => void frames.push(chunk) };
    subscribe(connection);
    try {
      await endedMinutesAgo(TTL_MINUTES + 60);
      await sweep();
    } finally {
      unsubscribe(connection);
    }

    expect(existsSync(stagedPathOf(id))).toBe(false);
    expect((await download(id)).statusCode).toBe(404);
    expect(frames.join('')).toContain(`event: ${DATA_EXCHANGE_JOB_CHANGED}\n`);
    const latest = await authGet(ownerToken, '/api/export-jobs');
    expect(latest.json()).toMatchObject({ job: { id, status: 'ready', archiveAvailable: false } });
  });

  it('AC-590: a new export deletes the archive of the earlier one', async () => {
    const first = await readyExport();
    expect(existsSync(stagedPathOf(first))).toBe(true);

    expect((await authPost(ownerToken, '/api/export-jobs')).statusCode).toBe(201);

    expect(existsSync(stagedPathOf(first))).toBe(false);
    expect((await download(first)).statusCode).toBe(404);
  });

  it('ARCHITECTURE.md § Directory Notes: the staged archive and its folder are closed to other users of the machine', async () => {
    const id = await readyExport();
    expect((await stat(stagedPathOf(id))).mode & 0o777).toBe(0o600);
    expect((await stat(path.dirname(stagedPathOf(id)))).mode & 0o077).toBe(0);
  });

  describe('restart', () => {
    /** One job per kind that a restart cut off while pending and while running. */
    const CUT_OFF = [
      { kind: 'export', status: 'pending' },
      { kind: 'export', status: 'running' },
      { kind: 'import', status: 'pending' },
      { kind: 'import', status: 'running' },
    ] as const;

    /** Create the cut-off jobs, each with its partial archive, then boot. */
    async function restart() {
      const stagingDir = getEnv().TAKEOUT_STAGING_DIR;
      await mkdir(stagingDir, { recursive: true });
      const jobs = CUT_OFF.map(({ kind, status }) => {
        const id = crypto.randomUUID();
        return { id, kind, status, partial: stagedArtifactPath(stagingDir, kind, id) };
      });
      for (const { id, kind, status, partial } of jobs) {
        await writeFile(partial, 'partial');
        await db.execute(sql`
          INSERT INTO data_exchange_job (id, kind, status) VALUES (${id}, ${kind}, ${status})`);
      }
      const error = vi.fn();
      await reapAbandonedDataExchangeJobs({ db, stagingDir, logger: { info: vi.fn(), error } });
      return { jobs, error };
    }

    async function jobRow(id: string) {
      const { rows } = await db.execute(sql`
        SELECT status, error_detail, finished_at FROM data_exchange_job WHERE id = ${id}`);
      return rows[0] as { status: string; error_detail: string; finished_at: string | null };
    }

    it('AC-600: ends every job in progress as failed, drops its partial archive and keeps ended jobs', async () => {
      const ended = await readyExport();
      const { jobs } = await restart();

      for (const { id, kind, status, partial } of jobs) {
        const row = await jobRow(id);
        expect(row.status, `${status} ${kind}`).toBe('failed');
        expect(row.finished_at).not.toBeNull();
        expect(existsSync(partial)).toBe(false);
      }
      expect((await jobRow(ended)).status).toBe('ready');
      expect((await download(ended)).statusCode).toBe(200);
    });

    it('AC-595: the reason says whether the earlier data may already be replaced', async () => {
      const { jobs } = await restart();
      const reasons = await Promise.all(
        jobs.map(async ({ id }) => (await jobRow(id)).error_detail),
      );
      // A pending import was still uploading; a running one may be mid-restore.
      expect(reasons).toEqual([
        STRINGS.dataExchange.exportRestarted,
        STRINGS.dataExchange.exportRestarted,
        STRINGS.dataExchange.importRestartedUpload,
        STRINGS.dataExchange.importRestarted,
      ]);
    });

    it('AC-810, AC-332: each ended job has a log line with the cause and one audit entry', async () => {
      const { jobs, error } = await restart();
      for (const { id, kind } of jobs) {
        expect(error).toHaveBeenCalledWith(
          expect.objectContaining({ jobId: id, error_hint: expect.stringContaining('restart') }),
          EVENT_DATA_EXCHANGE_BOOT_REAPER,
        );
        expect(await auditActions(id)).toEqual([`${kind}_failed`]);
      }
    });
  });

  /**
   * Run a build whose archive write fails: a directory sits at the staged
   * path. The race fails a build that waits on its stream forever.
   */
  async function runBuildWithWriteFault(): Promise<DataExchangeJob | null> {
    const jobs = new DataExchangeJobService(db);
    const job = await jobs.create('export', null);
    const stagingDir = getEnv().TAKEOUT_STAGING_DIR;
    const archivePath = stagedArtifactPath(stagingDir, 'export', job.id);
    await mkdir(archivePath, { recursive: true });

    const owner = await db.execute(
      sql`SELECT id FROM users WHERE username = ${SEED_USERS.owner.username}`,
    );

    try {
      await Promise.race([
        runExportBuild({
          db,
          jobs,
          storage: storageClient(),
          caller: { ...TEST_OWNER, id: owner.rows[0]!.id as string },
          jobId: job.id,
          logger: { info: vi.fn(), error: vi.fn() },
          binaryAgeRecipient: process.env.BINARY_AGE_RECIPIENT ?? '',
          binaryAgeIdentityPath: process.env.BINARY_AGE_IDENTITY_PATH ?? '',
          stagingDir,
        }),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('runExportBuild hung — never reached terminal')), 8000),
        ),
      ]);
      return await jobs.get(job.id);
    } finally {
      await rm(archivePath, { recursive: true, force: true });
    }
  }

  // The write's own error names the staged path.
  it('AC-809, AC-332: a failed write ends the export with a reason that names no path or error text, and one audit entry', async () => {
    const job = await runBuildWithWriteFault();
    expect(job).toMatchObject({
      status: 'failed',
      errorDetail: STRINGS.dataExchange.failedInternal,
    });
    expect(await auditActions(job!.id)).toEqual(['export_failed']);
  });
});
