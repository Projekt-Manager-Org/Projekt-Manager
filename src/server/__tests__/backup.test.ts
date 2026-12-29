/**
 * API integration tests: Layer 2 encrypted backup — Tier 1 run contract.
 *
 *   - AC-165 [crit]: a restored copy that differs from its source uploads
 *     nothing and fails the run, naming the table.
 *   - AC-166 [crit]: a copy that matches uploads the backup and its
 *     manifest and records the run as succeeded at its time.
 *   - AC-167 [crit]: both are uploaded encrypted. A run that cannot
 *     encrypt: `backup-status.test.ts`, with every other failing step.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { sql } from 'drizzle-orm';
import path from 'path';
import { fileURLToPath } from 'url';
import type pg from 'pg';

import { createDatabase } from '../db/connection.js';
import { seed } from '../seed.js';
import type { Database } from '../db/connection.js';

import {
  makeStubUploader,
  fakeCiphertext,
  fakeEncrypt,
  readStatusRowAsMirror,
  STAND_IN_DUMP,
  standInDumpAndVerify,
} from '../../test/backupTestHarness.js';

import { computeManifest, runBackup, type Manifest } from '../services/backup.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.resolve(__dirname, '../db/migrations');

describe('Layer 2 backup — Tier 1 run contract (§15.22 AC-165/166/167)', () => {
  let db: Database;
  let pool: pg.Pool;

  beforeAll(async () => {
    const conn = createDatabase();
    db = conn.db;
    pool = conn.pool;
    await pool.query('SELECT 1');
    await migrate(db, { migrationsFolder });
    await seed(db, { force: true });
  });

  afterAll(async () => {
    if (pool) {
      // Restore the migration's pre-seed singleton so a long-lived
      // shared DB (pre-isolation runs, accidental dev-DB targeting)
      // doesn't carry our fixture state into the next session.
      await db.execute(sql`DELETE FROM meta_backup_status`);
      await db.execute(
        sql`INSERT INTO meta_backup_status (singleton, last_backup_ok) VALUES (TRUE, FALSE)`,
      );
      await pool.end();
    }
  });

  beforeEach(async () => {
    // Reset the status row between tests so residue from an earlier
    // run does not leak into these assertions.
    await db.execute(sql`DELETE FROM meta_backup_status`);
  });

  describe('AC-165: a restored copy that differs from its source', () => {
    // `projects` is a table the seed fills.
    it.each<[string, (m: Manifest) => Manifest]>([
      [
        'in its number of rows',
        (m) => ({ ...m, projects: { ...m.projects!, rowCount: m.projects!.rowCount + 1 } }),
      ],
      ['in content alone', (m) => ({ ...m, projects: { ...m.projects!, checksum: 'other' } })],
      ['by a missing table', ({ projects: _, ...rest }) => rest],
    ])('%s: uploads nothing and names the table', async (_, damage) => {
      const { uploader, uploads } = makeStubUploader();

      const result = await runBackup({
        db,
        ...standInDumpAndVerify(db),
        uploader,
        encrypt: fakeEncrypt,
        verifyManifest: async () => damage(await computeManifest(db)),
      });

      expect(result).toMatchObject({ ok: false, failedTable: 'projects' });
      expect(uploads).toEqual([]);
      expect(await readStatusRowAsMirror(db)).toMatchObject({
        lastBackupOk: false,
        lastBackupError: 'tier-1-mismatch on projects',
      });
    });
  });

  it('AC-166, AC-167: uploads the encrypted manifest and dump and records the run as succeeded', async () => {
    const { uploader, uploads } = makeStubUploader();
    const now = new Date('2026-04-17T10:00:00.000Z');

    const result = await runBackup({
      db,
      ...standInDumpAndVerify(db),
      uploader,
      encrypt: fakeEncrypt,
      now,
    });

    // Keys per ADR-0020 § Decision. The store gets the encryptor's output
    // and nothing else.
    const manifest = new TextEncoder().encode(JSON.stringify(result.ok && result.manifest));
    expect(uploads.map(({ key, data }) => ({ key, data }))).toEqual([
      {
        key: 'daily/2026-04-17T10:00:00.000Z.manifest.json.age',
        data: fakeCiphertext(manifest),
      },
      {
        key: 'daily/2026-04-17T10:00:00.000Z.dump.age',
        data: fakeCiphertext(STAND_IN_DUMP),
      },
    ]);
    expect(await readStatusRowAsMirror(db)).toMatchObject({
      lastBackupOk: true,
      lastBackupAt: now.toISOString(),
    });
  });

  it('leaves no dump without its manifest when an upload fails (#1153)', async () => {
    // The newest dump is what a drill and `fetch latest` take; without its
    // manifest both fail until the next good backup.
    const stored: string[] = [];
    const { uploader } = makeStubUploader({
      upload: async (key) => {
        if (stored.length === 1) throw new Error('store unavailable (test simulation)');
        stored.push(key);
      },
    });

    const result = await runBackup({
      db,
      ...standInDumpAndVerify(db),
      uploader,
      encrypt: fakeEncrypt,
    });

    expect(result.ok).toBe(false);
    expect(stored.filter((key) => key.endsWith('.dump.age'))).toEqual([]);
  });
});
