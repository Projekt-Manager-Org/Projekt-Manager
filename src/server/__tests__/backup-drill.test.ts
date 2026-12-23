/**
 * API integration tests: Layer 2 Tier 2 drill (verify-on-cycle).
 *
 * AC-168 [crit]: without the operator's private identity a drill is
 * skipped. A skip is not a failure and writes nothing, so the badge ages
 * instead of turning red. What a drill that runs records lives in
 * `backup-status.test.ts`.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { sql } from 'drizzle-orm';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

import { createDatabase } from '../db/connection.js';
import { seed } from '../seed.js';
import type { Database } from '../db/connection.js';

import { runDrill } from '../services/backup-drill.js';
import { makeStubUploader, readStatusRowAsMirror } from '../../test/backupTestHarness.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.resolve(__dirname, '../db/migrations');

describe('Layer 2 drill without the private identity (§15.22 AC-168)', () => {
  let db: Database;
  let pool: pg.Pool;
  let keyDir: string;

  beforeAll(async () => {
    const conn = createDatabase();
    db = conn.db;
    pool = conn.pool;
    await pool.query('SELECT 1');
    await migrate(db, { migrationsFolder });
    await seed(db, { force: true });

    // Emulate a tmpfs-style mount point with a temp directory. The
    // drill MUST NOT assume a specific absolute path — the identity
    // path is passed through explicitly so the test can control it.
    keyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-backup-key-'));
  });

  afterAll(async () => {
    try {
      // Restore the migration's pre-seed singleton so a long-lived
      // shared DB (pre-isolation runs, accidental dev-DB targeting)
      // doesn't carry our fixture timestamp into the next session.
      if (pool) {
        await db.execute(sql`DELETE FROM meta_backup_status`);
        await db.execute(
          sql`INSERT INTO meta_backup_status (singleton, last_backup_ok) VALUES (TRUE, FALSE)`,
        );
      }
      await fs.rm(keyDir, { recursive: true, force: true });
    } finally {
      if (pool) await pool.end();
    }
  });

  const notReached = async (): Promise<never> => {
    throw new Error('reached without a private identity');
  };

  it.each([
    ['was never loaded', null],
    // The operator ran the loader and pasted nothing.
    ['is empty', ''],
  ])('AC-168: skips the drill and writes nothing when the identity %s', async (_, content) => {
    const identityPath = path.join(keyDir, 'identity');
    if (content !== null) await fs.writeFile(identityPath, content);
    await db.execute(sql`DELETE FROM meta_backup_status`);
    await db.execute(sql`
      INSERT INTO meta_backup_status
        (last_backup_ok, last_backup_at, last_drill_at, last_drill_ok, updated_at)
      VALUES
        (true, '2026-04-10T00:00:00Z', '2026-04-01T00:00:00Z', true, '2026-04-10T00:00:00Z')
    `);
    const before = await readStatusRowAsMirror(db);
    const { uploader, mirrorCalls } = makeStubUploader();

    const result = await runDrill({
      db,
      uploader,
      identityPath,
      download: notReached,
      decrypt: notReached,
      verifyManifest: notReached,
    });

    expect(result).toEqual({ outcome: 'skipped', reason: 'key-absent' });
    expect(await readStatusRowAsMirror(db)).toEqual(before);
    expect(mirrorCalls).toEqual([]);
  });
});
