/**
 * Integration tests: the import job's routes — confirmation, permissions,
 * upload, conflicts, stalled uploads (verification.md §15.14). What a finished
 * upload restores: `data-exchange-import-archive.test.ts`.
 *
 * The uploaded bytes are no archive, so a completed upload ends `failed`.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import crypto from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import type pg from 'pg';

import { startApp, stopApp, getApp, login, authGet } from '../../test/api-helpers.js';
import {
  EXPECTED_RESTORE_PHRASE,
  SEED_DEFAULT_PASSWORD,
  SEED_USERS,
} from '../../test/seedAssumptions.js';
import { createDatabase, type Database } from '../db/connection.js';
import { seed } from '../seed.js';
import { createStorageClientFromEnv } from '../storage/fromEnv.js';
import { getEnv } from '../config/env.js';
import { STRINGS } from '../../config/strings.js';
import { DataExchangeJobService } from '../services/DataExchangeJobService.js';
import { stagedArtifactPath } from '../services/takeout-staging.js';
import {
  runTakeoutStagingReaper,
  EVENT_TAKEOUT_STAGING_REAPER,
} from '../services/takeout-staging-reaper.js';

interface ImportJobRow {
  id: string;
  status: 'pending' | 'running' | 'ready' | 'failed';
  errorDetail: string | null;
}

type Confirmation = { override?: boolean; confirmation_phrase?: string };

const CONFIRMED: Confirmation = { override: true, confirmation_phrase: EXPECTED_RESTORE_PHRASE };
const TTL_MINUTES = 1440;
const POLL_TIMEOUT_MS = 10_000;
const POLL_INTERVAL_MS = 100;

function stagedPathOf(jobId: string): string {
  return stagedArtifactPath(getEnv().TAKEOUT_STAGING_DIR, 'import', jobId);
}

describe('Import job', { timeout: 30_000 }, () => {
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
  });

  /** `POST /api/import-jobs` for an upload of `uploadLength` bytes. */
  function startImport(uploadLength: number, body: Confirmation = CONFIRMED, token = ownerToken) {
    return getApp().inject({
      method: 'POST',
      url: '/api/import-jobs',
      headers: {
        cookie: `session=${token}`,
        'upload-length': String(uploadLength),
        'content-type': 'application/json',
      },
      payload: body,
    });
  }

  async function startedImport(uploadLength: number): Promise<string> {
    const res = await startImport(uploadLength);
    expect(res.statusCode).toBe(201);
    return (res.json() as ImportJobRow).id;
  }

  /** `HEAD :id/archive`: the offset the server stopped at. */
  async function uploadOffset(jobId: string): Promise<string | undefined> {
    const res = await getApp().inject({
      method: 'HEAD',
      url: `/api/import-jobs/${jobId}/archive`,
      headers: { cookie: `session=${ownerToken}` },
    });
    return res.headers['upload-offset'] as string | undefined;
  }

  /** `PATCH :id/archive`: append `chunk` at `offset`. */
  function upload(jobId: string, offset: number, chunk: Buffer | Readable) {
    return getApp().inject({
      method: 'PATCH',
      url: `/api/import-jobs/${jobId}/archive`,
      headers: {
        cookie: `session=${ownerToken}`,
        'upload-offset': String(offset),
        'content-type': 'application/offset+octet-stream',
      },
      payload: chunk,
    });
  }

  async function jobRow(jobId: string): Promise<ImportJobRow> {
    return (await authGet(ownerToken, `/api/import-jobs/${jobId}`)).json() as ImportJobRow;
  }

  /** Complete an upload of invalid bytes and wait until the job has failed. */
  async function failedImport(): Promise<string> {
    const id = await startedImport(1024);
    expect((await upload(id, 0, crypto.randomBytes(1024))).statusCode).toBe(200);
    const deadline = Date.now() + POLL_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if ((await jobRow(id)).status === 'failed') return id;
      await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    }
    throw new Error(`import job ${id} did not fail within ${POLL_TIMEOUT_MS}ms`);
  }

  async function importJobIds(): Promise<string[]> {
    const { rows } = await db.execute(sql`SELECT id FROM data_exchange_job WHERE kind = 'import'`);
    return (rows as { id: string }[]).map((r) => r.id);
  }

  async function auditActions(jobId: string): Promise<string[]> {
    const { rows } = await db.execute(
      sql`SELECT action FROM audit_log WHERE entity_type = 'data_import' AND entity_id = ${jobId}`,
    );
    return (rows as { action: string }[]).map((r) => r.action);
  }

  describe('confirmation', () => {
    it('AC-591: refuses an unconfirmed import into a deployment that holds data', async () => {
      const res = await startImport(1024, {});
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('TARGET_NOT_EMPTY');
      expect(await importJobIds()).toEqual([]);
    });

    describe('without business data', () => {
      afterAll(async () => {
        await seed(db, { force: true });
        ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
      });

      it('AC-591: one customer is data; a deployment without any needs no confirmation', async () => {
        await db.execute(sql`TRUNCATE customers, invoice_sequence CASCADE`);
        await db.execute(sql`INSERT INTO customers (name) VALUES ('Einziger Kunde')`);
        expect((await startImport(1024, {})).statusCode).toBe(409);

        await db.execute(sql`TRUNCATE customers CASCADE`);
        expect((await startImport(1024, {})).statusCode).toBe(201);
      });
    });

    it.each([
      ['no phrase', undefined],
      ['another phrase', `nicht ${EXPECTED_RESTORE_PHRASE}`],
      ['the phrase in lower case', EXPECTED_RESTORE_PHRASE.toLowerCase()],
    ])('AC-592: refuses a confirmation with %s', async (_label, phrase) => {
      const res = await startImport(1024, { override: true, confirmation_phrase: phrase });
      expect(res.statusCode).toBe(422);
      expect(res.json().code).toBe('RESTORE_CONFIRMATION_MISMATCH');
      expect(await importJobIds()).toEqual([]);
    });

    it('AC-592: accepts the phrase, spaces around it included', async () => {
      const res = await startImport(1024, {
        override: true,
        confirmation_phrase: `  ${EXPECTED_RESTORE_PHRASE}\n`,
      });
      expect(res.statusCode).toBe(201);
    });
  });

  describe('access', () => {
    const operations = [
      ['POST', '/api/import-jobs'],
      ['GET', '/api/import-jobs'],
      ['GET', '/api/import-jobs/:id'],
      ['HEAD', '/api/import-jobs/:id/archive'],
      ['PATCH', '/api/import-jobs/:id/archive'],
    ] as const;

    function request(method: (typeof operations)[number][0], url: string, token?: string) {
      return getApp().inject({
        method,
        url,
        headers: {
          ...(token ? { cookie: `session=${token}` } : {}),
          'upload-length': '1024',
          'upload-offset': '0',
          ...(method === 'PATCH' ? { 'content-type': 'application/offset+octet-stream' } : {}),
        },
        ...(method === 'PATCH' ? { payload: crypto.randomBytes(16) } : {}),
      });
    }

    it.each(operations)(
      'AC-574: %s %s refuses a request without a session',
      async (method, url) => {
        const id = await startedImport(1024);
        expect((await request(method, url.replace(':id', id))).statusCode).toBe(401);
        expect(await uploadOffset(id)).toBe('0');
      },
    );

    // `office` may export but not import.
    it.each(operations)(
      'AC-576: %s %s refuses a user without data:restore',
      async (method, url) => {
        const id = await startedImport(1024);
        const token = await login(SEED_USERS.office.username, SEED_DEFAULT_PASSWORD);
        expect((await request(method, url.replace(':id', id), token)).statusCode).toBe(403);
        expect(await importJobIds()).toEqual([id]);
        expect(await uploadOffset(id)).toBe('0');
      },
    );
  });

  it('#878: of two pages continuing one upload at the same offset, one lands and the other is refused', async () => {
    const id = await startedImport(4096);
    const chunk = crypto.randomBytes(1000);

    // The first body stalls before its first byte, so both requests see offset 0.
    const slow = new Readable({ read() {} });
    setTimeout(() => {
      slow.push(chunk);
      slow.push(null);
    }, 300);
    const first = upload(id, 0, slow);
    await new Promise((r) => setTimeout(r, 100));
    const atOnce = await Promise.all([first, upload(id, 0, chunk)]);
    const late = await upload(id, 0, chunk);

    expect(atOnce.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(late.statusCode).toBe(409);
    expect(late.json().code).toBe('UPLOAD_OFFSET_CONFLICT');
    expect(await uploadOffset(id)).toBe('1000');
  });

  // The runner reads the staged archive again after the wipe.
  it('#878: a completed upload takes no more bytes', async () => {
    const id = await failedImport();
    const res = await upload(id, 1024, crypto.randomBytes(16));
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('UPLOAD_NOT_ACCEPTED');
    expect(await uploadOffset(id)).toBe('1024');
  });

  it('#890: the import surfaces do not serve an export job, nor turn it into an import', async () => {
    const { id } = await new DataExchangeJobService(db).create('export', null);
    expect((await authGet(ownerToken, `/api/import-jobs/${id}`)).statusCode).toBe(404);
    expect(await uploadOffset(id)).toBeUndefined();
    expect((await upload(id, 0, crypto.randomBytes(64))).statusCode).toBe(404);

    const { rows } = await db.execute(sql`SELECT kind, status FROM data_exchange_job`);
    expect(rows).toEqual([{ kind: 'export', status: 'pending' }]);
  });

  it('AC-331: refuses a second import while one is in progress', async () => {
    const id = await startedImport(4096);
    for (const status of ['pending', 'running']) {
      if (status === 'running') await new DataExchangeJobService(db).markRunning(id);
      const second = await startImport(4096);
      expect(second.statusCode, status).toBe(409);
      expect(second.json().code).toBe('IMPORT_JOB_ACTIVE');
    }
    expect(await importJobIds()).toEqual([id]);
  });

  it('AC-331, AC-590: an ended import does not block a new one, which deletes its archive', async () => {
    const first = await failedImport();
    expect(existsSync(stagedPathOf(first))).toBe(true);

    await startedImport(1024);

    expect(existsSync(stagedPathOf(first))).toBe(false);
  });

  it('ARCHITECTURE.md § Directory Notes: the uploaded archive and its folder are closed to other users of the machine', async () => {
    const id = await startedImport(4096);
    expect((await upload(id, 0, crypto.randomBytes(1000))).statusCode).toBe(200);
    expect(statSync(stagedPathOf(id)).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(stagedPathOf(id))).mode & 0o077).toBe(0);
  });

  it('AC-332: a failed import has exactly one audit entry', async () => {
    expect(await auditActions(await failedImport())).toEqual(['import_failed']);
  });

  describe('AC-599: an upload without progress for the TTL', () => {
    const lastProgressMinutesAgo = (id: string, minutes: number) => {
      const at = new Date(Date.now() - minutes * 60_000).toISOString();
      return db.execute(
        sql`UPDATE data_exchange_job SET created_at = ${at}, updated_at = ${at} WHERE id = ${id}`,
      );
    };
    const sweep = (error = vi.fn()) =>
      runTakeoutStagingReaper({
        db,
        storage: createStorageClientFromEnv(getEnv()),
        stagingDir: getEnv().TAKEOUT_STAGING_DIR,
        logger: { info: vi.fn(), error },
        ttlMinutes: TTL_MINUTES,
      });

    it('AC-332, AC-810: ends failed with one audit entry and a log line with the cause; its partial upload is deleted', async () => {
      const id = await startedImport(4096);
      expect((await upload(id, 0, crypto.randomBytes(1000))).statusCode).toBe(200);
      await lastProgressMinutesAgo(id, TTL_MINUTES + 60);
      const error = vi.fn();

      await sweep(error);

      expect(await jobRow(id)).toMatchObject({
        status: 'failed',
        errorDetail: STRINGS.dataExchange.importStalled,
      });
      expect(existsSync(stagedPathOf(id))).toBe(false);
      expect(await auditActions(id)).toEqual(['import_failed']);
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ jobId: id, error_hint: expect.stringContaining('stalled') }),
        EVENT_TAKEOUT_STAGING_REAPER,
      );
    });

    it('AC-599: ends one that never received a byte', async () => {
      const id = await startedImport(4096);
      await lastProgressMinutesAgo(id, TTL_MINUTES + 60);
      await sweep();
      expect((await jobRow(id)).status).toBe('failed');
    });

    it('AC-599: keeps one whose last chunk arrived within the TTL', async () => {
      const id = await startedImport(4096);
      await lastProgressMinutesAgo(id, TTL_MINUTES + 60);
      expect((await upload(id, 0, crypto.randomBytes(1000))).statusCode).toBe(200);

      await sweep();

      expect((await jobRow(id)).status).toBe('pending');
      expect(await uploadOffset(id)).toBe('1000');
    });
  });
});
