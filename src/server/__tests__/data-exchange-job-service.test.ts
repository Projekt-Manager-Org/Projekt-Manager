/**
 * Integration test: a job change reaches every open Daten view
 * (ARCHITECTURE.md § Realtime Invalidation).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

import { createDatabase, type Database } from '../db/connection.js';
import { validateEnvRuntime } from '../config/env.js';
import { DataExchangeJobService } from '../services/DataExchangeJobService.js';
import { subscribe, unsubscribe } from '../sse/bus.js';
import { DATA_EXCHANGE_JOB_CHANGED } from '../../config/sseEvents.js';

const migrationsFolder = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../db/migrations',
);

describe('DataExchangeJobService', () => {
  let db: Database;
  let pool: pg.Pool;

  beforeAll(async () => {
    validateEnvRuntime();
    ({ db, pool } = createDatabase());
    await migrate(db, { migrationsFolder });
  });

  afterAll(async () => {
    await pool.end();
  });

  it('ARCHITECTURE.md § Realtime Invalidation: every change of a job but an upload chunk emits one event', async () => {
    const jobs = new DataExchangeJobService(db);
    const frames: string[] = [];
    const connection = { write: (chunk: string) => void frames.push(chunk) };
    const eventsDuring = async <T>(change: () => Promise<T>, expected = 1): Promise<T> => {
      frames.length = 0;
      const result = await change();
      expect(
        frames.filter((f) => f.includes(`event: ${DATA_EXCHANGE_JOB_CHANGED}\n`)),
      ).toHaveLength(expected);
      return result;
    };
    const audit = { entityLabel: 'Test', payload: {} };

    subscribe(connection);
    try {
      const built = await eventsDuring(() => jobs.create('export', null));
      await eventsDuring(() => jobs.markRunning(built.id));
      await eventsDuring(() => jobs.updateProgress(built.id, { filesDone: 1 }));
      await eventsDuring(() =>
        jobs.markReady(built.id, null, [], { action: 'export_built', ...audit }),
      );

      const broken = await eventsDuring(() => jobs.create('import', null));
      await eventsDuring(() =>
        jobs.markFailed(broken.id, 'Grund', { action: 'import_failed', ...audit }),
      );

      const uploaded = await eventsDuring(() => jobs.create('import', null));
      await eventsDuring(() => jobs.touchUpload(uploaded.id, 1), 0);
      await eventsDuring(() =>
        jobs.markRunningIfPending(uploaded.id, { bytesTotal: 1, archiveRef: 'x' }),
      );
      await eventsDuring(() =>
        jobs.failIfStill(uploaded.id, 'import', 'Grund', { status: 'running' }),
      );
    } finally {
      unsubscribe(connection);
    }
  });
});
