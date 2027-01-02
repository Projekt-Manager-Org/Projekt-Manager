/**
 * API integration tests: Layer 2 backup — the waits AC-345 covers that
 * are neither a subprocess nor a manifest statement.
 *
 * Covers verification.md §15.22:
 *   - AC-345 [crit], off-host half: requests to the object store carry a
 *     wall-clock limit that aborts rather than warns, and a transfer that
 *     stalls after the response has begun is given up as well.
 *   - AC-345 [crit], silent-database half: every pool a run opens gives up
 *     on a database that stops answering.
 *   - AC-345 [crit], status-write half: the run's own status write gives
 *     up on lock contention instead of blocking forever, and the log says
 *     why. It is the write that reports every other failure, so it is the
 *     one wait whose hanging costs the report as well as the tick.
 *
 * The subprocess half lives in `backup-tools.test.ts`; the manifest
 * transaction's half in `backup-snapshot.test.ts`.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { sql } from 'drizzle-orm';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import os from 'node:os';
import path from 'path';
import { fileURLToPath } from 'url';
import type pg from 'pg';

import { createDatabase, type Database } from '../db/connection.js';
import { seed } from '../seed.js';
import { makeStubUploader, fakeEncrypt } from '../../test/backupTestHarness.js';
import { createBackupHandler, openBackupDatabase } from '../backup-runner.js';
import { logger } from '../logger.js';
import { computeManifestInInstance, probeSocket } from '../services/ephemeralPg.js';
import { buildClient } from '../services/backupStorage.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.resolve(__dirname, '../db/migrations');

/** Short enough that the test does not park for the production 30s. */
const TEST_LOCK_TIMEOUT_MS = 250;

describe('Layer 2 backup — object-store requests are bounded (§15.22 AC-345)', () => {
  it('gives the storage client a wall-clock bound that aborts rather than warns', async () => {
    const client = buildClient({
      endpoint: 'https://example.invalid',
      bucket: 'irrelevant',
      accessKeyId: 'irrelevant',
      secretAccessKey: 'irrelevant',
      region: 'irrelevant',
    });

    // `@smithy/node-http-handler` defaults requestTimeout /
    // connectionTimeout / socketTimeout all to 0 — no bound at all. The store
    // is the run's only off-host dependency and therefore the likeliest
    // thing in a tick to black-hole; unbounded, that parks the tick and
    // croner's `protect: true` suppresses every later run.
    //
    // `configProvider` is the handler's own resolved config. It is not
    // public API, so an SDK upgrade that renames it fails here — which
    // is the outcome we want: a loud test failure beats a client that
    // silently stopped bounding.
    // `as unknown as` because the SDK types `requestHandler` as a union
    // that covers the fetch handler too, and that branch has no
    // `configProvider` to narrow against.
    const handler = client.config.requestHandler as unknown as {
      configProvider: Promise<{
        requestTimeout?: number;
        connectionTimeout?: number;
        socketTimeout?: number;
        throwOnRequestTimeout?: boolean;
      }>;
    };
    const resolved = await handler.configProvider;

    expect(resolved.requestTimeout).toBeGreaterThan(0);
    expect(resolved.connectionTimeout).toBeGreaterThan(0);
    // `requestTimeout` ends once the response has begun. A download that
    // stalls after that is bounded by `socketTimeout` alone (#1153).
    expect(resolved.socketTimeout).toBeGreaterThan(0);
    // Load-bearing on its own: without it the handler logs a warning at
    // the bound and keeps waiting, so the timeout does not time out.
    expect(resolved.throwOnRequestTimeout).toBe(true);
  });
});

describe('Layer 2 backup — a silent database is given up on (§15.22 AC-345, #1153)', () => {
  const PORT = 54321;
  /** Well inside the time to the next tick. */
  const LIMIT_MS = 30 * 60_000;
  /** AuthenticationOk, then ReadyForQuery (idle), in the Postgres wire protocol. */
  const LOGIN_OK = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0, 0x5a, 0, 0, 0, 5, 0x49]);

  let socketDir: string;
  let server: Server;
  let sockets: Socket[];

  beforeEach(() => {
    socketDir = mkdtempSync(path.join(os.tmpdir(), 'pm-silent-db-'));
    sockets = [];
    // Socket I/O stays real; only the client's own limits run on fake time.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(async () => {
    vi.useRealTimers();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    rmSync(socketDir, { recursive: true, force: true });
  });

  /**
   * A server that answers `answered` messages of a connection (the first is
   * the login) and none after. Resolves `stuck` once it leaves one waiting.
   */
  async function silentAfter(answered: number): Promise<{ stuck: Promise<void> }> {
    let leftWaiting!: () => void;
    const stuck = new Promise<void>((resolve) => (leftWaiting = resolve));
    server = createServer((socket) => {
      sockets.push(socket);
      socket.on('error', () => {});
      let messages = 0;
      socket.on('data', () => {
        messages += 1;
        if (messages <= answered) socket.write(LOGIN_OK);
        else leftWaiting();
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(path.join(socketDir, `.s.PGSQL.${PORT}`), resolve),
    );
    return { stuck };
  }

  const runnerQuery = async (): Promise<void> => {
    const { pool } = openBackupDatabase(
      `postgresql://pm@/pm?host=${encodeURIComponent(socketDir)}&port=${PORT}`,
    );
    try {
      await pool.query('SELECT 1');
    } finally {
      await pool.end();
    }
  };
  const verifyManifest = () => computeManifestInInstance({ socketDir, port: PORT });
  const readiness = async (): Promise<void> => {
    if (!(await probeSocket(socketDir, PORT))) throw new Error('not ready');
  };

  it.each([
    ["the runner's pool", 'login', 0, runnerQuery],
    ["the runner's pool", 'query', 1, runnerQuery],
    ['the verify manifest', 'login', 0, verifyManifest],
    ['the verify manifest', 'query', 1, verifyManifest],
    ['the verify readiness probe', 'query', 1, readiness],
  ])('%s, on an unanswered %s', async (_, __, answered, attempt) => {
    const { stuck } = await silentAfter(answered);
    const settled = attempt().then(
      () => 'answered',
      () => 'given up',
    );

    await stuck;
    await vi.advanceTimersByTimeAsync(LIMIT_MS);

    expect(await settled).toBe('given up');
  });
});

describe('Layer 2 backup — the status write is bounded (§15.22 AC-345)', () => {
  let db: Database;
  let pool: pg.Pool;
  let blockerPool: pg.Pool;

  beforeAll(async () => {
    // The pool the backup runner builds: a session-level `lock_timeout`
    // covers every statement, including the ones outside the manifest
    // transaction that `SET LOCAL` cannot reach.
    const conn = createDatabase({ lockTimeoutMs: TEST_LOCK_TIMEOUT_MS });
    db = conn.db;
    pool = conn.pool;
    await pool.query('SELECT 1');
    await migrate(db, { migrationsFolder });
    await seed(db, { force: true });

    // Separate pool for the blocker — taking the lock from `pool` would
    // bound the blocker itself.
    blockerPool = createDatabase().pool;
  });

  afterAll(async () => {
    if (blockerPool) await blockerPool.end();
    if (pool) {
      await db.execute(sql`DELETE FROM meta_backup_status`);
      await db.execute(
        sql`INSERT INTO meta_backup_status (singleton, last_backup_ok) VALUES (TRUE, FALSE)`,
      );
      await pool.end();
    }
  });

  it('fails the run instead of blocking forever when the status table is locked, and logs why', async () => {
    // The nastiest shape in the family: the blocked resource is the
    // table the run reports failures on. Unbounded, `runBackup` never
    // returns, the tick never completes, and the freshness badge stays
    // green on the last success — nothing is written because nothing
    // *can* be written. Bounded, the run ends and the operator sees a
    // stale badge go red on schedule.
    const blocker = await blockerPool.connect();
    const { uploader, uploads } = makeStubUploader();
    const log = vi.spyOn(logger, 'error').mockReturnValue();
    try {
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE meta_backup_status IN ACCESS EXCLUSIVE MODE');

      const exitCode = await createBackupHandler({
        db,
        uploader,
        encrypt: fakeEncrypt,
        sendSignal: async () => {},
        // Both throw so a regression that gets this far fails loudly
        // rather than passing for the wrong reason.
        dumpSource: async () => {
          throw new Error('dump source reached despite a locked status table');
        },
        verifyManifest: async () => {
          throw new Error('verify reached despite a locked status table');
        },
      })();

      expect(exitCode).toBe(1);
      // The row cannot be written, so the log carries the reason. Drizzle's
      // own message is only "Failed query: INSERT …"; Postgres' reason sits
      // on `cause` (#1153).
      expect(JSON.stringify(log.mock.calls)).toMatch(/lock timeout/);

      expect(uploads).toHaveLength(0);
    } finally {
      log.mockRestore();
      await blocker.query('ROLLBACK');
      blocker.release();
    }
  });
});
