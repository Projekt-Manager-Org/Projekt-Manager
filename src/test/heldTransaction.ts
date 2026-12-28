/**
 * Races between requests, made deterministic: a transaction of the test holds
 * a row, the requests queue behind it, then it ends.
 */

import { expect } from 'vitest';
import type { Pool } from 'pg';

export async function waitForBlocked(pool: Pool, n: number): Promise<void> {
  const deadline = Date.now() + 3_000;
  let seen = 0;
  while (Date.now() < deadline) {
    const { rows } = await pool.query(
      `SELECT COUNT(*)::int AS c FROM pg_stat_activity
        WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`,
    );
    seen = (rows[0] as { c: number }).c;
    if (seen >= n) return;
    await new Promise<void>((r) => setTimeout(r, 20));
  }
  expect(seen, `expected ${n} writes queued behind the held row`).toBeGreaterThanOrEqual(n);
}

/**
 * One `holder` transaction: run `during` while it is open, wait for
 * `blocked` writes to queue behind it, then end it with `finish`.
 */
export async function withHolder<T>(
  pool: Pool,
  setup: (holder: { query: (q: string, v?: unknown[]) => Promise<unknown> }) => Promise<void>,
  during: () => Promise<T>,
  { finish = 'COMMIT', blocked = 1 }: { finish?: 'COMMIT' | 'ROLLBACK'; blocked?: number } = {},
): Promise<T> {
  const holder = await pool.connect();
  try {
    await holder.query('BEGIN');
    await setup(holder);
    const pending = during();
    await waitForBlocked(pool, blocked);
    await holder.query(finish);
    return await pending;
  } finally {
    holder.release();
  }
}
