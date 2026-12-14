/**
 * API integration tests — server-side export JOB lifecycle (TDD red).
 *
 * Drives the operator-facing full-account takeout EXPORT job defined in
 * verification.md §15.14 ("Export job") + data-model.md §5.18, pinning:
 *
 *   - AC-583 — create + status + latest endpoints, perm gate,
 *     async pending → running → ready advance.
 *   - Range-capable download, 409 EXPORT_JOB_NOT_READY
 *     before ready, 404 after the staging reaper sweeps the artifact.
 *   - AC-331 — one active export job per kind (409
 *     EXPORT_JOB_ACTIVE carrying the active id); a prior ready/failed
 *     job does not block (export half only — import endpoints unbuilt).
 *   - AC-332 — exactly one audit_log row at the terminal
 *     transition, entity_type='data_import'; progress writes none.
 *   - AC-602 — every lifecycle transition emits a
 *     data_exchange_job_changed SSE frame; progress is throttled; the
 *     frame is invalidation-only (no job payload in the body).
 *   - AC-589 — a ready artifact aged past the takeout staging
 *     TTL is swept by the scheduled reaper; the download then 404s.
 *
 * TIMING — `POST /api/export-jobs` fire-and-forgets the build, which on a
 * fresh seed reaches `ready` in well under a second. An arm that needs a
 * job to still be `pending` must mint the row through
 * `DataExchangeJobService.create()`, not through the route: going through
 * POST races the runner, and the failure is a confusing "expected 201 to
 * be 409/200" rather than a timeout. The not-ready download arm and the
 * AC-331 active-job guard were both fixed for exactly this.
 *
 * The archive-content + completeness arms (AC-583 / AC-584 / AC-585) live in the
 * sibling file `data-exchange-export-archive.test.ts`.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import crypto from 'node:crypto';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

import { startApp, stopApp, getApp, login, authGet, authPost } from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { createDatabase, type Database } from '../db/connection.js';
import { type StorageClient, type AttachmentStorageClient } from '../storage/client.js';
import { createStorageClientFromEnv } from '../storage/fromEnv.js';
import { getEnv } from '../config/env.js';
import { DATA_EXCHANGE_JOB_CHANGED } from '../../config/sseEvents.js';
import {
  reapAbandonedDataExchangeJobs,
  EVENT_DATA_EXCHANGE_BOOT_REAPER,
} from '../services/data-exchange-boot-reaper.js';
import { STRINGS } from '../../config/strings.js';
import { runExportBuild } from '../services/takeout-export-runner.js';
import { stagedArtifactPath } from '../services/takeout-staging.js';
import {
  DataExchangeJobService,
  type DataExchangeJob,
} from '../services/DataExchangeJobService.js';
import type { AuthUser } from '../middleware/auth.js';
import { TEST_OBJECT_ENVELOPE } from '../../test/fixtures/objectEnvelope.js';

const migrationsFolder = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../db/migrations',
);

// ---------------------------------------------------------------------
// Job row wire shape — camelCase per data-model.md §5.18. Kept local so
// the assertions read tightly without re-pulling the domain type.
// ---------------------------------------------------------------------
interface ExportJobRow {
  id: string;
  kind: 'export' | 'import';
  status: 'pending' | 'running' | 'ready' | 'failed';
  filesTotal: number;
  filesDone: number;
  bytesTotal: number;
  bytesDone: number;
  currentItem: string | null;
  errorDetail: string | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

// ---------------------------------------------------------------------
// SSE bus fake — mirrors data-exchange-job-service.test.ts. Subscribe a
// fake connection, then count `event: <NAME>\n` frames anchored on the
// catalog constant so a sibling event name cannot collide.
// ---------------------------------------------------------------------
interface SseConnection {
  write(chunk: string): void;
}
interface SseBusModule {
  subscribe(c: SseConnection): void;
  unsubscribe(c: SseConnection): void;
}
interface SubscribedFake extends SseConnection {
  chunks: string[];
}

async function loadBus(): Promise<SseBusModule> {
  const p = '../sse/bus.js';
  return (await import(/* @vite-ignore */ p)) as unknown as SseBusModule;
}

function subscribeFake(bus: SseBusModule): SubscribedFake {
  const conn: SubscribedFake = {
    chunks: [],
    write(chunk: string): void {
      this.chunks.push(chunk);
    },
  };
  bus.subscribe(conn);
  return conn;
}

function countJobChanged(conn: SubscribedFake): number {
  const matches = conn.chunks
    .join('')
    .match(new RegExp(`event: ${DATA_EXCHANGE_JOB_CHANGED}\\n`, 'g'));
  return matches ? matches.length : 0;
}

// ---------------------------------------------------------------------
// Takeout staging reaper — contract surface (AC-589).
// Resolved lazily via dynamic import (parity with the orphan/hidden reaper
// tests' `runAttachmentOrphanReaper` resolver shape) so the FILE loads even
// when only a subset of arms run. The module ships with this export job and
// sweeps `ready` export artifacts; the import leg widens it to `import`
// uploads (see data-exchange-import-archive.test.ts).
//
// Shape parallels the orphan / hidden reapers: invoked directly (no
// scheduler plumbing) with an injectable `now`, a TTL, a storage client
// for the VPS-local staging path, and a structured logger. `ttlMinutes`
// matches the sibling ATTACHMENT_*_REAPER_TTL_MINUTES env convention
// (default 1440 = the §12.2 24h).
// ---------------------------------------------------------------------
type ReaperLogFn = (ctx: Record<string, unknown>, event: string) => void;

interface TakeoutStagingReaperOptions {
  db: Database;
  storage: StorageClient;
  stagingDir: string;
  logger: { info: ReaperLogFn; error: ReaperLogFn };
  ttlMinutes: number;
  now?: Date;
}

async function runTakeoutStagingReaper(opts: TakeoutStagingReaperOptions): Promise<void> {
  // Specifier held in a variable (not a string literal) so `tsc` cannot
  // statically resolve — and thus cannot error on — the module. That was
  // load-bearing while the reaper was unbuilt; it now ships
  // (`services/takeout-staging-reaper.ts`), so the indirection and the
  // local `TakeoutStagingReaperOptions` duplicate are both vestigial. A
  // static import of `runTakeoutStagingReaper` + its exported
  // `RunTakeoutStagingReaperDeps` would replace this whole block.
  const p = '../services/takeout-staging-reaper.js';
  const mod = (await import(/* @vite-ignore */ p)) as {
    runTakeoutStagingReaper: (opts: TakeoutStagingReaperOptions) => Promise<void>;
  };
  return mod.runTakeoutStagingReaper(opts);
}

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------
const POLL_TIMEOUT_MS = 10_000;
const POLL_INTERVAL_MS = 100;

/**
 * Poll `GET /api/export-jobs/:id` until the job reaches a terminal
 * status (`ready` or `failed`), then return the row. Fails clearly on
 * timeout so the red run (no runner advancing the job) reports "never
 * reached terminal" rather than hanging.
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

/** Create an export job and assert the 201 + pending shape; return the row. */
async function createExportJob(token: string): Promise<ExportJobRow> {
  const res = await authPost(token, '/api/export-jobs');
  expect(res.statusCode).toBe(201);
  return res.json() as ExportJobRow;
}

function storageClient(): StorageClient {
  const env = getEnv();
  return createStorageClientFromEnv(env);
}

/** Count audit_log rows tagged with the synthetic deployment-level type. */
async function countDataImportAuditRows(db: Database): Promise<number> {
  const res = await db.execute(
    sql`SELECT COUNT(*)::int AS c FROM audit_log WHERE entity_type = 'data_import'`,
  );
  return (res.rows[0] as { c: number }).c;
}

describe('Export job — lifecycle, perms, download, audit, realtime, reaper', () => {
  let db: Database;
  let pool: pg.Pool;
  let ownerToken: string;

  beforeAll(async () => {
    await startApp();
    const conn = createDatabase();
    db = conn.db;
    pool = conn.pool;
    await pool.query('SELECT 1');
    await migrate(db, { migrationsFolder });
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
  });

  afterAll(async () => {
    await stopApp();
    await pool.end();
  });

  beforeEach(async () => {
    // Each arm starts with no job rows (so one-active-per-kind and
    // latest-is-null are deterministic) and no attachments (the seed
    // creates none; only the throttle arm seeds its own), so the build's
    // file set is known per arm.
    await db.execute(sql`DELETE FROM data_exchange_job`);
    await db.execute(sql`DELETE FROM attachments`);
  });

  // -------------------------------------------------------------------
  // AC-583 — create, status, latest; permission gate.
  // -------------------------------------------------------------------
  describe('AC-583: create + status + latest (data:export gated)', () => {
    it('POST /api/export-jobs unauthenticated → 401', async () => {
      const res = await getApp().inject({ method: 'POST', url: '/api/export-jobs' });
      expect(res.statusCode).toBe(401);
    });

    it('AC-576: POST /api/export-jobs without data:export → 403 NOT_PERMITTED', async () => {
      // arbeiter1 (worker) holds neither data:export nor data:restore.
      const workerToken = await login(SEED_USERS.worker1.username, SEED_DEFAULT_PASSWORD);
      const res = await authPost(workerToken, '/api/export-jobs');
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('NOT_PERMITTED');
    });

    it('POST /api/export-jobs with data:export → 201 pending row, zeroed counters', async () => {
      const job = await createExportJob(ownerToken);
      expect(job.kind).toBe('export');
      expect(job.status).toBe('pending');
      expect(job.filesDone).toBe(0);
      expect(job.bytesDone).toBe(0);
      expect(job.finishedAt).toBeNull();
      expect(typeof job.id).toBe('string');
    });

    it('the build advances pending → running → ready asynchronously', async () => {
      const created = await createExportJob(ownerToken);
      const terminal = await pollUntilTerminal(ownerToken, created.id);
      // A fresh seed has no `status='ready'` attachments to decrypt and
      // the binary identity is loaded per-fork, so the happy-path build
      // completes — it reaches `ready`, not `failed`.
      expect(terminal.status).toBe('ready');
      expect(terminal.startedAt).not.toBeNull();
      expect(terminal.finishedAt).not.toBeNull();
    });

    it('GET /api/export-jobs/:id returns the row; unknown id → 404 NOT_FOUND', async () => {
      const created = await createExportJob(ownerToken);

      const found = await authGet(ownerToken, `/api/export-jobs/${created.id}`);
      expect(found.statusCode).toBe(200);
      expect((found.json() as ExportJobRow).id).toBe(created.id);

      const missing = await authGet(ownerToken, `/api/export-jobs/${crypto.randomUUID()}`);
      expect(missing.statusCode).toBe(404);
      expect(missing.json().code).toBe('NOT_FOUND');
    });

    it('GET /api/export-jobs returns { job: null } on a fresh deployment', async () => {
      const res = await authGet(ownerToken, '/api/export-jobs');
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ job: null });
    });

    it('GET /api/export-jobs returns the latest job after a create', async () => {
      const created = await createExportJob(ownerToken);
      const res = await authGet(ownerToken, '/api/export-jobs');
      expect(res.statusCode).toBe(200);
      const body = res.json() as { job: ExportJobRow | null };
      expect(body.job?.id).toBe(created.id);
    });

    it('AC-576: GET /api/export-jobs without data:export → 403 NOT_PERMITTED', async () => {
      const bookkeeperToken = await login(SEED_USERS.bookkeeper.username, SEED_DEFAULT_PASSWORD);
      const res = await authGet(bookkeeperToken, '/api/export-jobs');
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('NOT_PERMITTED');
    });
  });

  // -------------------------------------------------------------------
  // Download: not-ready 409, ready stream, Range 206,
  // perm gate. (The post-reap 404 arm lives under AC-589 below.)
  // -------------------------------------------------------------------
  describe('Range-capable download', () => {
    it('download of a not-yet-ready job → 409 EXPORT_JOB_NOT_READY', async () => {
      // The row is minted directly rather than through POST: the create
      // route fire-and-forgets the build, which on a fresh seed (nothing to
      // decrypt) reaches `ready` ~20ms later — inside the gap before this
      // download lands on a loaded runner, turning the 409 into a 200. The
      // contract under test is status-based — a job that exists but is not
      // `ready` → 409, not a 404 — so a `pending` row with no runner
      // attached pins it without racing the build.
      const job = await new DataExchangeJobService(db).create('export', null);

      const res = await authGet(ownerToken, `/api/export-jobs/${job.id}/download`);
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('EXPORT_JOB_NOT_READY');
    });

    it('download of a ready job streams application/zip', async () => {
      const created = await createExportJob(ownerToken);
      const terminal = await pollUntilTerminal(ownerToken, created.id);
      expect(terminal.status).toBe('ready');

      const res = await authGet(ownerToken, `/api/export-jobs/${created.id}/download`);
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toContain('application/zip');
      expect((res.rawPayload as Buffer).length).toBeGreaterThan(0);
    });

    it('a ranged GET returns 206 Partial Content with exactly the requested bytes', async () => {
      const created = await createExportJob(ownerToken);
      await pollUntilTerminal(ownerToken, created.id);

      // Read the whole artifact first to know its length and to compare
      // the slice byte-for-byte.
      const full = await authGet(ownerToken, `/api/export-jobs/${created.id}/download`);
      expect(full.statusCode).toBe(200);
      const fullBytes = full.rawPayload as Buffer;
      expect(fullBytes.length).toBeGreaterThan(10);

      // Request a strict interior slice [start, end] inclusive.
      const start = 2;
      const end = 7; // inclusive → 6 bytes
      const ranged = await getApp().inject({
        method: 'GET',
        url: `/api/export-jobs/${created.id}/download`,
        headers: {
          cookie: `session=${ownerToken}`,
          range: `bytes=${start}-${end}`,
        },
      });

      expect(ranged.statusCode).toBe(206);
      const partial = ranged.rawPayload as Buffer;
      expect(partial.length).toBe(end - start + 1);
      // The returned bytes are exactly the corresponding window of the
      // full artifact — a real Range slice, not a re-sent whole body.
      expect(Buffer.compare(partial, fullBytes.subarray(start, end + 1))).toBe(0);
    });

    // AC-588 — a browser resumes an interrupted download only against a
    // strong validator, re-requesting the rest with `Range` + `If-Range`.
    describe('AC-588: an interrupted download resumes where it stopped', () => {
      function download(jobId: string, headers: Record<string, string> = {}) {
        return getApp().inject({
          method: 'GET',
          url: `/api/export-jobs/${jobId}/download`,
          headers: { cookie: `session=${ownerToken}`, ...headers },
        });
      }

      async function readyExport(): Promise<string> {
        const created = await createExportJob(ownerToken);
        expect((await pollUntilTerminal(ownerToken, created.id)).status).toBe('ready');
        return created.id;
      }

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

    it('a well-formed but unsatisfiable range → 416 with Content-Range bytes */size', async () => {
      const created = await createExportJob(ownerToken);
      await pollUntilTerminal(ownerToken, created.id);

      const full = await authGet(ownerToken, `/api/export-jobs/${created.id}/download`);
      const size = (full.rawPayload as Buffer).length;
      expect(size).toBeGreaterThan(0);

      // first-byte-pos beyond the artifact → 416 (RFC 7233 §4.4), not a
      // silent full 200. The header advertises the true size so the client
      // can re-issue a satisfiable range.
      const ranged = await getApp().inject({
        method: 'GET',
        url: `/api/export-jobs/${created.id}/download`,
        headers: { cookie: `session=${ownerToken}`, range: `bytes=${size + 100}-${size + 200}` },
      });
      expect(ranged.statusCode).toBe(416);
      expect(ranged.headers['content-range']).toBe(`bytes */${size}`);
    });

    it('AC-576: download without data:export → 403 NOT_PERMITTED', async () => {
      const created = await createExportJob(ownerToken);
      const workerToken = await login(SEED_USERS.worker1.username, SEED_DEFAULT_PASSWORD);
      const res = await authGet(workerToken, `/api/export-jobs/${created.id}/download`);
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('NOT_PERMITTED');
    });
  });

  // -------------------------------------------------------------------
  // #890 — the export surfaces answer only for export jobs: an import job's
  // id is unknown here, as an export job's id is on the import surfaces.
  // -------------------------------------------------------------------
  describe('an import job id is not found on the export surfaces (#890)', () => {
    it('the export surfaces do not serve an import job or its uploaded archive', async () => {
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
  });

  // -------------------------------------------------------------------
  // AC-331 — one active export job per kind (export half only).
  // -------------------------------------------------------------------
  describe('AC-331: one active export job per kind', () => {
    it('a second create while one is pending/running → 409 EXPORT_JOB_ACTIVE carrying the active id', async () => {
      // Minted directly rather than through POST, for the same reason as
      // the not-ready download arm above: the create route fire-and-forgets
      // the build, which on a fresh seed reaches `ready` ~20ms later — and
      // `activeOfKind` matches only `pending`/`running`, so a build that
      // finishes inside the gap clears the guard and this POST correctly
      // returns 201. The contract under test is status-based, so a
      // `pending` row with no runner attached pins it without racing.
      const first = await new DataExchangeJobService(db).create('export', null);

      const second = await authPost(ownerToken, '/api/export-jobs');
      expect(second.statusCode).toBe(409);
      const body = second.json();
      expect(body.code).toBe('EXPORT_JOB_ACTIVE');
      // The response carries the active job's id so the UI re-attaches
      // rather than starting a second build. The id is surfaced on the
      // error body; assert it equals the first job regardless of the
      // exact envelope key the route picks.
      expect(JSON.stringify(body)).toContain(first.id);
    });

    it('a fresh create succeeds after the prior job reaches a terminal state', async () => {
      const first = await createExportJob(ownerToken);
      const terminal = await pollUntilTerminal(ownerToken, first.id);
      expect(['ready', 'failed']).toContain(terminal.status);

      // A prior ready/failed job does NOT block — the new build supersedes it.
      const second = await authPost(ownerToken, '/api/export-jobs');
      expect(second.statusCode).toBe(201);
      const secondJob = second.json() as ExportJobRow;
      expect(secondJob.id).not.toBe(first.id);
      expect(secondJob.status).toBe('pending');
    });
  });

  // -------------------------------------------------------------------
  // AC-332 — exactly one audit_log row at the terminal
  // transition; progress updates write none.
  // -------------------------------------------------------------------
  describe('AC-332: single audit row at the terminal transition', () => {
    it('a finished export job writes exactly one data_import audit row', async () => {
      const before = await countDataImportAuditRows(db);

      const created = await createExportJob(ownerToken);
      await pollUntilTerminal(ownerToken, created.id);

      const after = await countDataImportAuditRows(db);
      // Exactly one row regardless of how many progress updates ran in
      // between — progress mutations do not route through the
      // single-write-path helper (data-model §5.18).
      expect(after - before).toBe(1);
    });

    it('the terminal audit row carries entity_type = data_import', async () => {
      const created = await createExportJob(ownerToken);
      await pollUntilTerminal(ownerToken, created.id);

      const res = await db.execute(
        sql`SELECT entity_type FROM audit_log
            WHERE entity_type = 'data_import'
            ORDER BY created_at DESC
            LIMIT 1`,
      );
      expect(res.rows.length).toBe(1);
      expect((res.rows[0] as { entity_type: string }).entity_type).toBe('data_import');
    });
  });

  // -------------------------------------------------------------------
  // AC-602 — realtime: lifecycle transitions emit a frame,
  // progress is throttled, the frame is invalidation-only.
  // -------------------------------------------------------------------
  describe('AC-602: realtime invalidation', () => {
    it('every lifecycle transition emits a data_exchange_job_changed frame', async () => {
      const bus = await loadBus();
      const conn = subscribeFake(bus);
      try {
        const created = await createExportJob(ownerToken);
        await pollUntilTerminal(ownerToken, created.id);

        // pending (create) → running → ready is three transitions; the
        // job emits at least one frame per transition. A looser `>= 2`
        // would pass even if a transition silently dropped its frame, so
        // pin the full lifecycle floor.
        expect(countJobChanged(conn)).toBeGreaterThanOrEqual(3);
      } finally {
        bus.unsubscribe(conn);
      }
    });

    it('progress emissions are throttled — far fewer frames than files processed', async () => {
      // Seed many ready attachments so the build streams many files. If
      // progress emitted one frame per file the count would be ~N; the
      // throttle keeps it well below. Assert a strict inequality against
      // the file count so an un-throttled implementation fails.
      const fileCount = await seedManyReadyAttachments(40);

      const bus = await loadBus();
      const conn = subscribeFake(bus);
      try {
        const created = await createExportJob(ownerToken);
        await pollUntilTerminal(ownerToken, created.id);
        // Lifecycle frames (3) + a throttled subset of progress frames.
        // Far fewer than one-per-file: assert strictly below the file count.
        expect(countJobChanged(conn)).toBeLessThan(fileCount);
      } finally {
        bus.unsubscribe(conn);
      }
    });

    it('the frame body is invalidation-only — carries no job payload', async () => {
      const bus = await loadBus();
      const conn = subscribeFake(bus);
      try {
        const created = await createExportJob(ownerToken);
        await pollUntilTerminal(ownerToken, created.id);

        // Isolate the data lines of this event's frames. A correct
        // invalidation-only frame carries no serialized job — so the
        // job id never appears in any `data:` line.
        const joined = conn.chunks.join('');
        expect(joined).toContain(`event: ${DATA_EXCHANGE_JOB_CHANGED}\n`);
        const dataLines = joined.split('\n').filter((line) => line.startsWith('data:'));
        for (const line of dataLines) {
          expect(line).not.toContain(created.id);
          expect(line).not.toContain('"status"');
          expect(line).not.toContain('archiveRef');
        }
      } finally {
        bus.unsubscribe(conn);
      }
    });
  });

  // -------------------------------------------------------------------
  // AC-589 — staging reaper sweeps an aged ready artifact; the
  // download then 404s.
  //
  // TTL injection: §12.2 specifies the takeout staging TTL as a [C] value
  // (24h default) like the orphan-reaper TTL — whose env var
  // (ATTACHMENT_ORPHAN_REAPER_TTL_MINUTES) lives in config/env.ts, not in
  // §12.2 prose. The takeout knob (TAKEOUT_STAGING_TTL_MINUTES, default
  // 1440) lands in env.ts at implementation. This arm injects ttlMinutes
  // directly — the shape attachments-reaper.test.ts uses — pinning the
  // OBSERVABLE contract (aged artifact swept → archiveRef nulled →
  // download 404s), not the env wiring.
  // -------------------------------------------------------------------
  describe('AC-589: staging reaper sweeps the aged ready artifact', () => {
    it('a ready artifact older than the TTL is swept and the download then 404s', async () => {
      const ttlMinutes = 1440; // §12.2 default (24h) in the sibling _MINUTES unit

      const created = await createExportJob(ownerToken);
      const terminal = await pollUntilTerminal(ownerToken, created.id);
      expect(terminal.status).toBe('ready');

      // The staged path is derivable from (kind, id) — the route no longer
      // echoes archiveRef on the wire (Finding F1), so assert the on-disk
      // staging artifact directly.
      const stagedPath = stagedArtifactPath(getEnv().TAKEOUT_STAGING_DIR, 'export', created.id);
      expect(existsSync(stagedPath)).toBe(true);

      // The download is live before the sweep.
      const before = await authGet(ownerToken, `/api/export-jobs/${created.id}/download`);
      expect(before.statusCode).toBe(200);

      // Backdate the job's finishedAt well past the TTL so the reaper's
      // age predicate selects it, then run the reaper with `now` = real
      // time. (finishedAt is the natural staging-clock anchor for a
      // `ready` export artifact.)
      await db.execute(sql`
        UPDATE data_exchange_job
        SET finished_at = ${new Date(Date.now() - (ttlMinutes + 60) * 60 * 1000).toISOString()}
        WHERE id = ${created.id}
      `);

      await runTakeoutStagingReaper({
        db,
        storage: storageClient(),
        stagingDir: getEnv().TAKEOUT_STAGING_DIR,
        logger: { info: vi.fn(), error: vi.fn() },
        ttlMinutes,
        now: new Date(),
      });

      // Reaper deletes the staged file and nulls archiveRef; the row
      // persists (operational metadata) so the download resolves to 404.
      const after = await authGet(ownerToken, `/api/export-jobs/${created.id}/download`);
      expect(after.statusCode).toBe(404);
      expect(after.json().code).toBe('NOT_FOUND');

      // The staged file is gone on disk (the observable of "archiveRef nulled
      // + file swept", now that the ref is no longer on the wire).
      expect(existsSync(stagedPath)).toBe(false);
    });
  });

  // -------------------------------------------------------------------
  // AC-608 — the job tells the client whether its archive still exists,
  // and an open Daten view learns of the sweep without a reload.
  // -------------------------------------------------------------------
  describe('AC-608: the job reports whether its archive is still available', () => {
    it('a ready export reports its archive; after the sweep it reports none and signals the change', async () => {
      const ttlMinutes = 1440;
      const created = await createExportJob(ownerToken);
      expect((await pollUntilTerminal(ownerToken, created.id)).status).toBe('ready');

      const byId = await authGet(ownerToken, `/api/export-jobs/${created.id}`);
      expect(byId.json()).toMatchObject({ archiveAvailable: true });

      await db.execute(sql`
        UPDATE data_exchange_job
        SET finished_at = ${new Date(Date.now() - (ttlMinutes + 60) * 60 * 1000).toISOString()}
        WHERE id = ${created.id}
      `);
      const bus = await loadBus();
      const conn = subscribeFake(bus);
      try {
        await runTakeoutStagingReaper({
          db,
          storage: storageClient(),
          stagingDir: getEnv().TAKEOUT_STAGING_DIR,
          logger: { info: vi.fn(), error: vi.fn() },
          ttlMinutes,
          now: new Date(),
        });
        expect(countJobChanged(conn)).toBeGreaterThanOrEqual(1);
      } finally {
        bus.unsubscribe(conn);
      }

      const afterById = await authGet(ownerToken, `/api/export-jobs/${created.id}`);
      expect(afterById.json()).toMatchObject({ status: 'ready', archiveAvailable: false });
      const latest = await authGet(ownerToken, '/api/export-jobs');
      expect(latest.json()).toMatchObject({
        job: { id: created.id, status: 'ready', archiveAvailable: false },
      });
    });
  });

  // -------------------------------------------------------------------
  // Pre-sweep on new create — back-to-back export jobs must NOT accumulate
  // staged plaintext archives on disk. When a prior ready export exists with
  // a staged file, a new POST /api/export-jobs must:
  //   (a) delete the prior staged file from disk,
  //   (b) null the prior job's archive_ref (so its download 404s).
  // -------------------------------------------------------------------
  describe('AC-590: pre-sweep on new create: prior staged export artifact discarded', () => {
    it('second create sweeps the first ready artifact and nulls archiveRef', async () => {
      // Build a complete export job (reaches ready and stages a file on disk).
      const first = await createExportJob(ownerToken);
      const terminal = await pollUntilTerminal(ownerToken, first.id);
      expect(terminal.status).toBe('ready');

      // The staged path is derivable from (kind, id) — the route no longer
      // echoes archiveRef on the wire (Finding F1). Verify the staged file
      // exists before the second create.
      const firstStagedPath = stagedArtifactPath(getEnv().TAKEOUT_STAGING_DIR, 'export', first.id);
      await expect(stat(firstStagedPath)).resolves.toBeDefined();

      // Create a second export job — this should sweep the first.
      const secondRes = await authPost(ownerToken, '/api/export-jobs');
      expect(secondRes.statusCode).toBe(201);

      // (a) The first job's staged file must no longer exist on disk.
      await expect(stat(firstStagedPath)).rejects.toThrow();

      // (b) The first job's download now 404s — the archive_ref was nulled
      // (the observable of the sweep, with the ref no longer on the wire).
      const firstDownload = await authGet(ownerToken, `/api/export-jobs/${first.id}/download`);
      expect(firstDownload.statusCode).toBe(404);
      expect(firstDownload.json().code).toBe('NOT_FOUND');
    });
  });

  // -------------------------------------------------------------------
  // Staged-archive confidentiality — the zip holds decrypted plaintext of
  // all business data + every passwordHash, so it must not be readable by
  // other UIDs on the VPS (ADR-0024 trust radius). File 0600 is the
  // load-bearing control (content), dir 0700 hides the in-flight job ids.
  // -------------------------------------------------------------------
  describe('staged archive permissions (0600 file / 0700 dir)', () => {
    it('writes the staged zip without group/other access, in a private dir', async () => {
      const created = await createExportJob(ownerToken);
      const terminal = await pollUntilTerminal(ownerToken, created.id);
      expect(terminal.status).toBe('ready');

      // Derive the staged path from (kind, id) — the route no longer echoes
      // archiveRef on the wire (Finding F1).
      const stagedPath = stagedArtifactPath(getEnv().TAKEOUT_STAGING_DIR, 'export', created.id);

      const fileStat = await stat(stagedPath);
      // No read/write/exec for group or other on the plaintext archive.
      expect(fileStat.mode & 0o077).toBe(0);
      expect(fileStat.mode & 0o777).toBe(0o600);

      const dirStat = await stat(path.dirname(stagedPath));
      expect(dirStat.mode & 0o077).toBe(0);
    });
  });

  // -------------------------------------------------------------------
  // Boot reconciliation (data-model.md §5.18) — a restart abandons any
  // in-flight job; reap pending/running → failed (freeing the
  // one-active-per-kind slot) and delete the partial staged archive.
  // -------------------------------------------------------------------
  describe('AC-600: boot reconciliation of abandoned jobs', () => {
    it('reaps pending/running → failed + deletes their staged files; terminal rows untouched', async () => {
      const stagingDir = getEnv().TAKEOUT_STAGING_DIR;
      const ids = {
        pending: crypto.randomUUID(),
        running: crypto.randomUUID(),
        ready: crypto.randomUUID(),
        failed: crypto.randomUUID(),
      };
      const pendingPath = path.join(stagingDir, `${ids.pending}.zip`);
      const runningPath = path.join(stagingDir, `${ids.running}.zip`);
      const readyPath = path.join(stagingDir, `${ids.ready}.zip`);
      // A crash can leave a partial archive for an in-flight job (archive_ref
      // still null — markReady never ran); the ready job has a complete one.
      await writeFile(pendingPath, 'partial-pending');
      await writeFile(runningPath, 'partial-running');
      await writeFile(readyPath, 'complete-ready');

      await db.execute(sql`
        INSERT INTO data_exchange_job (id, kind, status, archive_ref) VALUES
          (${ids.pending}, 'export', 'pending', NULL),
          (${ids.running}, 'export', 'running', NULL),
          (${ids.ready},   'export', 'ready',   ${readyPath}),
          (${ids.failed},  'import', 'failed',  NULL)
      `);

      const reaped = await reapAbandonedDataExchangeJobs({
        db,
        stagingDir,
        logger: { info: vi.fn(), error: vi.fn() },
      });
      expect(reaped).toBe(2);

      const res = await db.execute(
        sql`SELECT id, status, error_detail, finished_at FROM data_exchange_job`,
      );
      const byId = new Map(
        (
          res.rows as {
            id: string;
            status: string;
            error_detail: string | null;
            finished_at: string | null;
          }[]
        ).map((r) => [r.id, r]),
      );
      // pending + running reaped to failed, stamped + reasoned.
      for (const id of [ids.pending, ids.running]) {
        expect(byId.get(id)!.status).toBe('failed');
        expect(byId.get(id)!.error_detail).toBe(STRINGS.dataExchange.exportRestarted);
        expect(byId.get(id)!.finished_at).not.toBeNull();
      }
      // terminal rows untouched (the pre-existing failed keeps its null detail).
      expect(byId.get(ids.ready)!.status).toBe('ready');
      expect(byId.get(ids.failed)!.status).toBe('failed');
      expect(byId.get(ids.failed)!.error_detail).toBeNull();

      // Partial files of the reaped jobs are gone; the ready artifact survives.
      await expect(stat(pendingPath)).rejects.toThrow();
      await expect(stat(runningPath)).rejects.toThrow();
      expect((await stat(readyPath)).isFile()).toBe(true);

      // The slot is free: a fresh create succeeds (no 409 from the stale row).
      const created = await authPost(ownerToken, '/api/export-jobs');
      expect(created.statusCode).toBe(201);
    });

    it('AC-595: an abandoned import says whether its earlier data may already be replaced', async () => {
      // A `pending` import was still uploading; a `running` one may be past
      // its wipe, mid-restore (AC-595).
      const uploading = crypto.randomUUID();
      const restoring = crypto.randomUUID();
      await db.execute(sql`
        INSERT INTO data_exchange_job (id, kind, status) VALUES
          (${uploading}, 'import', 'pending'),
          (${restoring}, 'import', 'running')
      `);

      await reapAbandonedDataExchangeJobs({
        db,
        stagingDir: getEnv().TAKEOUT_STAGING_DIR,
        logger: { info: vi.fn(), error: vi.fn() },
      });

      const res = await db.execute(sql`SELECT id, error_detail FROM data_exchange_job`);
      const detail = new Map(
        (res.rows as { id: string; error_detail: string }[]).map((r) => [r.id, r.error_detail]),
      );
      expect(detail.get(uploading)).toBe(STRINGS.dataExchange.importRestartedUpload);
      expect(detail.get(restoring)).toBe(STRINGS.dataExchange.importRestarted);
    });

    it('AC-810: logs each reaped job with its cause', async () => {
      const ids = [crypto.randomUUID(), crypto.randomUUID()];
      await db.execute(sql`
        INSERT INTO data_exchange_job (id, kind, status) VALUES
          (${ids[0]}, 'export', 'running'),
          (${ids[1]}, 'import', 'pending')
      `);
      const error = vi.fn();

      await reapAbandonedDataExchangeJobs({
        db,
        stagingDir: getEnv().TAKEOUT_STAGING_DIR,
        logger: { info: vi.fn(), error },
      });

      for (const jobId of ids) {
        expect(error).toHaveBeenCalledWith(
          expect.objectContaining({
            event: EVENT_DATA_EXCHANGE_BOOT_REAPER,
            jobId,
            error_hint: expect.stringContaining('restart'),
          }),
          EVENT_DATA_EXCHANGE_BOOT_REAPER,
        );
      }
    });

    it('AC-332: records exactly one failed audit entry per reaped job, export and import', async () => {
      const jobs = [
        { id: crypto.randomUUID(), kind: 'export', status: 'pending', action: 'export_failed' },
        { id: crypto.randomUUID(), kind: 'export', status: 'running', action: 'export_failed' },
        { id: crypto.randomUUID(), kind: 'import', status: 'pending', action: 'import_failed' },
        { id: crypto.randomUUID(), kind: 'import', status: 'running', action: 'import_failed' },
      ] as const;
      for (const j of jobs) {
        await db.execute(sql`
          INSERT INTO data_exchange_job (id, kind, status) VALUES (${j.id}, ${j.kind}, ${j.status})
        `);
      }

      const reaped = await reapAbandonedDataExchangeJobs({
        db,
        stagingDir: getEnv().TAKEOUT_STAGING_DIR,
        logger: { info: vi.fn(), error: vi.fn() },
      });
      expect(reaped).toBe(jobs.length);

      for (const j of jobs) {
        const res = await db.execute(
          sql`SELECT action FROM audit_log WHERE entity_type = 'data_import' AND entity_id = ${j.id}`,
        );
        expect(res.rows).toEqual([{ action: j.action }]);
      }
    });

    it('is a no-op (returns 0) when nothing is abandoned', async () => {
      const reaped = await reapAbandonedDataExchangeJobs({
        db,
        stagingDir: getEnv().TAKEOUT_STAGING_DIR,
        logger: { info: vi.fn(), error: vi.fn() },
      });
      expect(reaped).toBe(0);
    });
  });

  // -------------------------------------------------------------------
  // Wholesale build-failure handling — a write-side fault must FAIL the
  // job (no hang, no process crash) so the one-active-per-kind slot frees
  // and the partial staged plaintext is cleaned. Regression guard for the
  // archiver finalize/pipeline ordering: awaiting finalize() (not the
  // pipeline) hung forever on a write error and leaked an unhandled
  // rejection.
  // -------------------------------------------------------------------
  describe('wholesale build failure (write fault)', () => {
    /**
     * Run a build whose staged-archive write fails: a DIRECTORY sits at the
     * deterministic staged path, so createWriteStream fails on open — the
     * write-side fault that previously hung the build. Returns the job.
     */
    async function runBuildWithWriteFault(): Promise<DataExchangeJob | null> {
      const jobs = new DataExchangeJobService(db);
      const job = await jobs.create('export', null);
      const stagingDir = getEnv().TAKEOUT_STAGING_DIR;
      const archivePath = path.join(stagingDir, `${job.id}.zip`);
      await mkdir(archivePath, { recursive: true });

      const ownerRow = (
        await db.execute(
          sql`SELECT id, display_name FROM users WHERE username = ${SEED_USERS.owner.username} LIMIT 1`,
        )
      ).rows[0] as { id: string; display_name: string };
      const caller: AuthUser = {
        id: ownerRow.id,
        username: SEED_USERS.owner.username,
        displayName: ownerRow.display_name,
        roles: ['owner'],
        email: null,
        themePreference: 'system',
        pushMuted: false,
      };

      try {
        // runExportBuild never rejects; it must REACH a terminal state.
        // Race a timeout so a hang regression fails loudly, not stalls.
        await Promise.race([
          runExportBuild({
            db,
            jobs,
            // Unused here (no ready attachments to decrypt); the wider
            // StorageClient helper type needs the cast to the route's
            // AttachmentStorageClient param.
            storage: storageClient() as AttachmentStorageClient,
            caller,
            jobId: job.id,
            logger: { info: vi.fn(), error: vi.fn() },
            binaryAgeRecipient: process.env.BINARY_AGE_RECIPIENT ?? '',
            binaryAgeIdentityPath: process.env.BINARY_AGE_IDENTITY_PATH ?? '',
            stagingDir,
          }),
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error('runExportBuild hung — never reached terminal')),
              8000,
            ),
          ),
        ]);
        return await jobs.get(job.id);
      } finally {
        await rm(archivePath, { recursive: true, force: true });
      }
    }

    it('marks the job failed within bounded time and does not hang', async () => {
      const after = await runBuildWithWriteFault();
      expect(after?.status).toBe('failed');
    });

    it('AC-809: the failure reason carries no server file path or error text', async () => {
      // The write fault's own message names the staged path (EISDIR … open '<path>').
      const after = await runBuildWithWriteFault();
      expect(after?.errorDetail).toBe(STRINGS.dataExchange.failedInternal);
      expect(after?.errorDetail).not.toContain(getEnv().TAKEOUT_STAGING_DIR);
    });
  });

  // -------------------------------------------------------------------
  // Local seed helper (throttle arm). Inserts N `status='ready'`
  // attachment rows against a seeded project with REAL backing
  // ciphertext + a real wrapped DEK so the build streams each file into
  // the archive (the throttle arm needs the build to actually process
  // many files). Raw-SQL attachment seeding is allowlisted under
  // __tests__/ per the audit-mutation architecture check (ADR-0021).
  //
  // Inlined rather than imported from data-exchange-export-all.ts (that
  // file is scheduled for retirement). The crypto wire shape mirrors
  // src/server/services/invoice/payloadCrypto.ts: nonce(12)||ct||tag(16).
  // -------------------------------------------------------------------
  async function seedManyReadyAttachments(count: number): Promise<number> {
    const { readFileSync } = await import('node:fs');
    const { KeyEnvelopeService } = await import('../services/KeyEnvelopeService.js');

    const recipient = process.env.BINARY_AGE_RECIPIENT;
    const identityPath = process.env.BINARY_AGE_IDENTITY_PATH;
    if (!recipient || !identityPath) {
      throw new Error(
        'seedManyReadyAttachments: BINARY_AGE_RECIPIENT / BINARY_AGE_IDENTITY_PATH unset — ' +
          'per-fork identity is provisioned in src/test/integration-setup.ts',
      );
    }
    const identity = readFileSync(identityPath, 'utf-8').trim();

    const projectRes = await db.execute(sql`SELECT id FROM projects LIMIT 1`);
    const projectId = (projectRes.rows[0] as { id: string }).id;

    const storage = storageClient();
    const svc = new KeyEnvelopeService({ recipient, identity });
    try {
      for (let i = 0; i < count; i++) {
        const id = crypto.randomUUID();
        const plaintext = Buffer.from(`throttle-file-${i}-${id}`);
        const dek = crypto.randomBytes(32);
        const nonce = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', dek, nonce);
        const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
        const tag = cipher.getAuthTag();
        const ciphertext = Buffer.concat([nonce, body, tag]);

        const originalKey = `attachments/${projectId}/${id}.orig`;
        await storage.upload(
          originalKey,
          ciphertext,
          'application/octet-stream',
          TEST_OBJECT_ENVELOPE,
        );
        const wrapped = Buffer.from(await svc.wrap(dek)).toString('base64');

        await db.execute(sql`
          INSERT INTO attachments
            (id, project_id, status, kind, label, filename, mime_type, size_bytes,
             ciphertext_size_bytes, original_key, has_thumbnail,
             wrapped_dek, wrapped_dek_version)
          VALUES (${id}, ${projectId}, 'ready', 'binary', 'sonstiges',
                  ${`throttle-${i}.bin`}, 'application/pdf', ${plaintext.length},
                  ${ciphertext.length}, ${originalKey}, FALSE,
                  ${wrapped}, 1)
        `);
      }
    } finally {
      svc.close();
    }
    return count;
  }
});
