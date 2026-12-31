/**
 * Database connection — Drizzle ORM over node-postgres.
 *
 * Reads DATABASE_URL from environment. Exports a factory
 * function so tests can create isolated connections.
 */

import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { validateEnvRuntime } from '../config/env.js';
import * as schema from './schema.js';
import { formatErrorChain } from '../format-error-chain.js';
import { logger } from '../logger.js';

const { Pool } = pg;

export type Database = ReturnType<typeof drizzle<typeof schema>>;

/**
 * A transaction handle — the argument Drizzle passes to a
 * `db.transaction(tx => ...)` callback.
 */
export type TxHandle = Parameters<Parameters<Database['transaction']>[0]>[0];

/**
 * A `Database` or a transaction handle. Repository READ functions accept
 * this — they are callable from top-level code (with `db`) and from
 * inside a transaction (with `tx`).
 */
export type TransactionalDatabase = Database | TxHandle;

declare const mutating: unique symbol;

/**
 * A transaction handle that `mutateInTx()` opened for an audited mutation,
 * or that `exemptFromAudit()` names as an exception (services/mutate.ts).
 * Repository writes on audited tables take only this, so a write from any
 * other transaction, or from a plain `Database`, fails `tsc` (ADR-0021).
 * The brand exists only in the type system; the audit-write-gate lint
 * rule refuses assertions that would forge it.
 */
export type MutatingDatabase = TxHandle & { readonly [mutating]: true };

export interface ConnectionOptions {
  connectionString?: string;
  /**
   * Session default for `lock_timeout`, in milliseconds, applied to
   * every connection this pool opens (node-postgres puts it in the
   * startup packet). Omitted = Postgres' default of "wait forever".
   *
   * The backup runner sets it (AC-345): every statement a run issues —
   * including the status-row write that reports the failure — must give
   * up rather than block behind an ACCESS EXCLUSIVE holder, because a
   * parked tick suppresses every later run through croner's
   * `protect: true`. A `SET LOCAL` inside the one transaction cannot
   * cover the writes that happen outside it, and a session-level `SET`
   * on a pooled client would leak into the next checkout.
   *
   * Not set for the app: a request that waits on a lock returns a slow
   * response, not a silent outage, and the timeout would surface as
   * user-visible errors during any migration.
   */
  lockTimeoutMs?: number;
  /**
   * Client-side limits, in milliseconds, on opening a connection and on
   * waiting for a query's answer. Omitted = no limit. The backup runner
   * sets both (AC-345): a server that stops answering cannot enforce a
   * timeout of its own.
   */
  connectTimeoutMs?: number;
  queryTimeoutMs?: number;
}

/**
 * Create a Drizzle database instance backed by a pg Pool.
 *
 * In production, DATABASE_URL must be explicitly set — no fallback is allowed.
 * In dev/test the convenience fallback still works.
 */
export function createDatabase(opts: ConnectionOptions = {}): {
  db: Database;
  pool: pg.Pool;
} {
  // Route env reads through the validated loader so there is a single
  // source of truth for NODE_ENV and friends (consolidation review C-3).
  // validateEnvRuntime() re-parses process.env on every call (the earlier
  // singleton cache was dropped to keep test fixtures truthful); calling
  // it defensively here is cheap and matches whatever start.ts saw.
  // Integration tests that call createDatabase() directly (db-constraints,
  // bootstrap, rate-limit) rely on this defensive call because they do not
  // go through start.ts.
  const env = validateEnvRuntime();
  const connectionString = opts.connectionString ?? env.DATABASE_URL;

  const pool = new Pool({
    connectionString,
    lock_timeout: opts.lockTimeoutMs,
    connectionTimeoutMillis: opts.connectTimeoutMs,
    query_timeout: opts.queryTimeoutMs,
  });
  attachPoolErrorHandler(pool);
  const db = drizzle(pool, { schema });

  return { db, pool };
}

/**
 * Keeps the process alive when a connection of the pool breaks (postgres
 * restart, `pg_terminate_backend`, network drop), and the pool complete. For
 * every `new Pool`.
 *
 * node-postgres emits `error` on the client, and an `error` without a listener
 * ends the process. The pool listens on a client only while it is idle, so
 * each client gets a listener of its own: one that a transaction holds would
 * have none (#1610).
 *
 * A held client leaves the pool here, not when its holder releases it: drizzle
 * never releases a client that breaks at `BEGIN`, and each one lost that way
 * is a connection less until the restart.
 */
export function attachPoolErrorHandler(pool: pg.Pool): void {
  const held = new WeakSet<pg.PoolClient>();
  pool.on('acquire', (client) => held.add(client));
  pool.on('release', (_err, client) => held.delete(client));
  pool.on('connect', (client) => {
    client.on('error', (err) => {
      logger.error({ error_message: formatErrorChain(err) }, 'pg-pool-client-error');
      if (!held.has(client)) return;
      client.release(err);
      // The holder's own release would throw: a client is released once.
      client.release = () => {};
    });
  });
  // The pool passes on the error of an idle client, logged above.
  pool.on('error', () => {});
}
