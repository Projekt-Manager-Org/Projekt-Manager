/**
 * A lost database connection does not end the process: `createDatabase()`
 * pools and every pool with `attachPoolErrorHandler`.
 *
 * node-postgres emits `error` on the client whose connection breaks, and an
 * `error` without a listener ends the process. It then costs an operator:
 * the restarted container has lost its keys (ADR-0024) and waits for them.
 * It happened with an idle connection, when scripts/sync-dev-to-vps.sh
 * terminated the app's, and with one that a transaction held (#1610).
 *
 * vitest reports an `error` without a listener as an unhandled error and
 * fails the run.
 */

import type { Socket } from 'node:net';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import pg from 'pg';

import { createDatabase } from '../db/connection.js';
import { logger } from '../logger.js';

const closables: pg.Pool[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (closables.length > 0) {
    const pool = closables.pop()!;
    await pool.end().catch(() => {
      /* best effort */
    });
  }
});

function open() {
  const { db, pool } = createDatabase();
  const killer = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  closables.push(pool, killer);
  return {
    db,
    pool,
    /** Resolves when the first connection of `pool` has ended. */
    disconnected: new Promise((resolve) => {
      pool.once('connect', (client) => client.once('end', resolve));
    }),
    terminate: (pid: number) => killer.query('SELECT pg_terminate_backend($1)', [pid]),
  };
}

const PID = sql`SELECT pg_backend_pid()::int AS pid`;

async function expectPoolServes(pool: pg.Pool) {
  const { rows } = await pool.query<{ ok: number }>('SELECT 1::int AS ok');
  expect(rows[0].ok).toBe(1);
}

describe('createDatabase, the connection is lost', () => {
  it('while idle: logs it and connects again', async () => {
    const { db, pool, disconnected, terminate } = open();
    const logged = vi.spyOn(logger, 'error');
    const { rows } = await db.execute<{ pid: number }>(PID);

    await terminate(rows[0].pid);
    await disconnected;

    expect(logged).toHaveBeenCalledWith(expect.anything(), 'pg-pool-client-error');
    await expectPoolServes(pool);
  });

  it('inside a transaction: fails only that transaction', async () => {
    const { db, pool, disconnected, terminate } = open();

    const transaction = db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ pid: number }>(PID);
      await terminate(rows[0].pid);
      // The connection ends between two statements, as while a transaction
      // waits for the object storage.
      await disconnected;
      await tx.execute(sql`SELECT 1`);
    });

    // The query's own error, not one about releasing the client twice.
    await expect(transaction).rejects.toThrow('Failed query');
    await expectPoolServes(pool);
  });

  it('as a transaction begins: gives its place in the pool back', async () => {
    const { db, pool } = open();
    pool.once('acquire', (client) => {
      const { stream } = (client as unknown as { connection: { stream: Socket } }).connection;
      stream.destroy(new Error('connection lost'));
    });

    await expect(db.transaction((tx) => tx.execute(sql`SELECT 1`))).rejects.toThrow();

    expect(pool.totalCount).toBe(0);
    await expectPoolServes(pool);
  });
});
