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

  it('ARCHITECTURE.md § Realtime Invalidation: every change of a job emits one event', async () => {
    const jobs = new DataExchangeJobService(db);
    const frames: string[] = [];
    const connection = { write: (chunk: string) => void frames.push(chunk) };
    const eventsDuring = async <T>(change: () => Promise<T>): Promise<T> => {
      frames.length = 0;
      const result = await change();
      expect(
        frames.filter((f) => f.includes(`event: ${DATA_EXCHANGE_JOB_CHANGED}\n`)),
      ).toHaveLength(1);
      return result;
    };

    subscribe(connection);
    try {
      const built = await eventsDuring(() => jobs.create(null));
      await eventsDuring(() => jobs.markRunning(built.id));
      await eventsDuring(() => jobs.updateProgress(built.id, { filesDone: 1 }));
      await eventsDuring(() => jobs.markReady(built.id, null, [], {}));

      const broken = await eventsDuring(() => jobs.create(null));
      await eventsDuring(() => jobs.markFailed(broken.id, 'Grund'));
    } finally {
      unsubscribe(connection);
    }
  });
});
