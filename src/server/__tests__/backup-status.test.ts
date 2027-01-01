/**
 * API integration tests: Layer 2 status record + manifest determinism.
 *
 *   - AC-174 [crit]: two manifests of one database state are equal,
 *     whatever the session's time zone. Otherwise Tier 1 and Tier 2 fail
 *     on sound backups.
 *   - AC-345, AC-370, AC-617, AC-618, AC-619, AC-620, AC-622 [crit]: the
 *     record each ending of a run and of a drill leaves.
 *   - AC-913 [crit]: a run or drill without the disk space it needs.
 *   - AC-914 [crit]: no ending leaves a file.
 *
 * What a run uploads (AC-165/166/167) lives in `backup.test.ts`, the
 * skipped drill (AC-168) in `backup-drill.test.ts`.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { sql } from 'drizzle-orm';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'path';
import { fileURLToPath } from 'url';
import type pg from 'pg';

import { validateEnvRuntime } from '../config/env.js';
import { createDatabase } from '../db/connection.js';
import { seed } from '../seed.js';
import type { Database } from '../db/connection.js';

import {
  makeStubUploader,
  fakeEncrypt,
  standInDumpAndVerify,
  readStatusRowAsMirror,
  readMirrorError,
  type BackupUploader,
} from '../../test/backupTestHarness.js';

import {
  runBackup,
  computeManifest,
  type Manifest,
  type RunBackupOptions,
} from '../services/backup.js';
import { runDrill, type DrillOptions } from '../services/backup-drill.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.resolve(__dirname, '../db/migrations');

/** The seed numbers its projects with the current year. */
const SEEDED_PROJECT = `${new Date().getFullYear()}-001`;

describe('Layer 2 backup — status record + manifest determinism', () => {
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
    await db.execute(sql`DELETE FROM meta_backup_status`);
  });

  // --------------------------------------------------------------
  // AC-174: manifest determinism. Two reads of the same state
  // produce byte-equal values; a 1-row perturbation changes them.
  // --------------------------------------------------------------
  describe('AC-174: manifest determinism', () => {
    it('produces byte-equal manifests for the same rows, however they are stored', async () => {
      const a = await computeManifest(db);
      // Same state in another physical order: a rewritten row moves.
      const moved = await db.execute(
        sql`UPDATE projects SET title = title WHERE number = ${SEEDED_PROJECT}`,
      );
      expect(moved.rowCount).toBe(1);
      const b = await computeManifest(db);
      expect(b).toEqual(a);
    });

    it('produces a different manifest after a 1-row perturbation', async () => {
      const before = await computeManifest(db);
      // Minimal mutation: flip one project's title. Guarded by a WHERE
      // that matches exactly one seeded row so the test doesn't depend
      // on implicit row order.
      const changed = await db.execute(
        sql`UPDATE projects SET title = title || ' (perturbation-test)' WHERE number = ${SEEDED_PROJECT}`,
      );
      expect(changed.rowCount).toBe(1);
      try {
        const after = await computeManifest(db);
        expect(after).not.toEqual(before);
      } finally {
        // Revert so sibling tests see the canonical seed dataset.
        await db.execute(
          sql`UPDATE projects SET title = regexp_replace(title, ' \\(perturbation-test\\)$', '') WHERE number = ${SEEDED_PROJECT}`,
        );
      }
    });

    // The checksum reads `timestamptz` through the session's time zone; a
    // source and a restored copy in different zones once failed every run.
    it('a run whose database session is not in UTC still matches a UTC copy', async () => {
      const inZone = (zone: string) => {
        const url = new URL(validateEnvRuntime().DATABASE_URL);
        url.searchParams.set('options', `-c TimeZone=${zone}`);
        return createDatabase({ connectionString: url.toString() });
      };
      const source = inZone('Asia/Tokyo');
      const copy = inZone('UTC');
      try {
        // A time to render: the row the run itself writes.
        await db.execute(sql`
          INSERT INTO meta_backup_status (singleton, last_backup_ok, last_backup_at)
          VALUES (TRUE, FALSE, '2026-04-20 15:30:45.123+00')
        `);
        const result = await runBackup({
          db: source.db,
          ...standInDumpAndVerify(copy.db),
          uploader: makeStubUploader().uploader,
          encrypt: fakeEncrypt,
        });
        expect(result.ok, result.ok ? '' : result.error).toBe(true);
      } finally {
        await source.pool.end();
        await copy.pool.end();
      }
    });
  });

  // --------------------------------------------------------------
  // Every way a run or a drill ends, against the record it leaves:
  //   - AC-345, AC-619: the step that failed and why, or the success.
  //   - AC-370: the other cycle's fields stay, `updatedAt` moves.
  //   - AC-617: the mirror carries the row; error fields cut to the step,
  //     because detail can quote data and the mirror is not encrypted.
  //   - AC-618, AC-622: a failed mirror write goes to `mirrorError` alone,
  //     until the next one succeeds.
  //   - AC-620: no credential in either.
  //   - AC-167, AC-344, AC-366: a failed run uploads nothing.
  //   - AC-914: none of its files is left.
  // --------------------------------------------------------------
  describe('AC-345, AC-366, AC-370, AC-617, AC-618, AC-619, AC-620, AC-622, AC-914: what a run and a drill record', () => {
    const NOW = new Date('2026-05-01T09:00:00.000Z');
    const PASSWORD = 'hunter2';
    /** Shaped like a driver error: the statement outside, the reason in its cause. */
    const fail = async (): Promise<never> => {
      throw new Error('Failed query', {
        cause: new Error(`refused by postgresql://pm:${PASSWORD}@db/pm`),
      });
    };
    const REASON = 'Failed query\n  caused by: refused by postgresql://<redacted>@db/pm';

    const SIDECAR: Manifest = { users: { rowCount: 1, checksum: 'a' } };
    /** A downloaded pair; the stand-in for `age` leaves it as it is. */
    const downloadOf =
      (manifest: string): DrillOptions['download'] =>
      async (dir) => {
        const files = {
          dump: path.join(dir, 'dump.age'),
          manifest: path.join(dir, 'manifest.age'),
        };
        await fs.writeFile(files.dump, 'dump');
        await fs.writeFile(files.manifest, manifest);
        return files;
      };

    /** Where runs put their files; nothing else does. */
    let workRoot: string;
    beforeEach(async () => {
      workRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-work-root-'));
      vi.stubEnv('TMPDIR', workRoot);
    });
    afterEach(async () => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      await fs.rm(workRoot, { recursive: true, force: true });
    });

    let identityPath: string;
    beforeAll(async () => {
      const keyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-drill-key-'));
      identityPath = path.join(keyDir, 'identity');
      await fs.writeFile(identityPath, 'AGE-SECRET-KEY-1-not-a-real-key');
    });
    afterAll(() => fs.rm(path.dirname(identityPath), { recursive: true, force: true }));

    const backup =
      (overrides: () => Partial<RunBackupOptions> = () => ({})) =>
      async (uploader: BackupUploader): Promise<boolean> =>
        (
          await runBackup({
            db,
            ...standInDumpAndVerify(db),
            uploader,
            encrypt: fakeEncrypt,
            now: NOW,
            ...overrides(),
          })
        ).ok;
    const drill =
      (overrides: Partial<DrillOptions> = {}) =>
      async (uploader: BackupUploader): Promise<boolean> =>
        (
          await runDrill({
            db,
            uploader,
            identityPath,
            download: downloadOf(JSON.stringify(SIDECAR)),
            decrypt: (cipherFile, _identity, plainFile) => fs.copyFile(cipherFile, plainFile),
            verifyManifest: async () => SIDECAR,
            now: NOW,
            ...overrides,
          })
        ).outcome === 'ok';

    interface Ending {
      cycle: 'backup' | 'drill';
      ending: string;
      run: (uploader: BackupUploader) => Promise<boolean>;
      /** The step the error names, and the reason after it; none on success. */
      step?: string;
      reason?: string;
      upload?: BackupUploader['upload'];
    }
    const ENDINGS: Ending[] = [
      { cycle: 'backup', ending: 'success', run: backup() },
      {
        cycle: 'backup',
        ending: 'no page checksums (AC-366)',
        // A dump would fail the run at another step. The setting is fixed when a
        // cluster is created, so its value is passed in.
        run: backup(() => ({ readDataChecksums: async () => 'off', dumpSource: fail })),
        step: 'precondition',
        reason:
          'data checksums are off on the source database — storage corruption would pass verification',
      },
      {
        cycle: 'backup',
        ending: 'no dump of the exported snapshot (AC-344)',
        run: backup(() => ({ dumpSource: fail })),
        step: 'source-capture',
        reason: REASON,
      },
      {
        cycle: 'backup',
        ending: 'no restore',
        run: backup(() => ({ verifyManifest: fail })),
        step: 'verify',
        reason: REASON,
      },
      {
        cycle: 'backup',
        ending: 'a restored copy that differs',
        run: backup(() => ({
          verifyManifest: async () => ({ ...(await computeManifest(db)), ...SIDECAR }),
        })),
        step: 'tier-1-mismatch on users',
      },
      {
        cycle: 'backup',
        ending: 'no encryption (AC-167)',
        run: backup(() => ({ encrypt: fail })),
        step: 'encrypt',
        reason: REASON,
      },
      {
        cycle: 'backup',
        ending: 'no upload',
        run: backup(),
        upload: fail,
        step: 'upload',
        reason: REASON,
      },
      { cycle: 'drill', ending: 'success', run: drill() },
      {
        cycle: 'drill',
        ending: 'no download',
        run: drill({ download: fail }),
        step: 'drill-download',
        reason: REASON,
      },
      {
        cycle: 'drill',
        ending: 'a manifest that does not decrypt',
        run: drill({
          decrypt: async (cipherFile, identity, plainFile) => {
            if (cipherFile.endsWith('dump.age')) return fs.copyFile(cipherFile, plainFile);
            throw new Error(`no identity matched any of the recipients in ${identity}`);
          },
        }),
        step: 'drill-decrypt',
        // The path of the private identity does not reach the record.
        reason: 'no identity matched any of the recipients in <identity>',
      },
      {
        cycle: 'drill',
        ending: 'an unreadable manifest',
        run: drill({ download: downloadOf('not a manifest') }),
        step: 'drill-manifest',
        reason: 'unreadable',
      },
      {
        cycle: 'drill',
        ending: 'no restore',
        run: drill({ verifyManifest: fail }),
        step: 'drill-verify',
        reason: REASON,
      },
      {
        cycle: 'drill',
        ending: 'a restored copy that differs',
        run: drill({ verifyManifest: async () => ({ users: { rowCount: 1, checksum: 'b' } }) }),
        step: 'drill-mismatch on users',
      },
    ];

    beforeEach(async () => {
      // Both cycles failed before, so a field that is wrongly kept, cleared
      // or taken from the other cycle shows.
      await db.execute(sql`
        INSERT INTO meta_backup_status
          (last_backup_at, last_backup_ok, last_backup_error,
           last_drill_at, last_drill_ok, last_drill_error, updated_at)
        VALUES
          ('2026-04-10T09:00:00Z', false, 'encrypt: earlier backup failure',
           '2026-04-10T09:02:00Z', false, 'drill-verify: earlier drill failure',
           '2026-04-10T09:02:00Z')
      `);
    });

    it.each(ENDINGS)('$cycle: $ending', async ({ cycle, run, step, reason, upload }) => {
      const ok = step === undefined;
      const error = [step, reason].filter(Boolean).join(': ') || null;
      const at = NOW.toISOString();
      const before = await readStatusRowAsMirror(db);
      const expected = {
        ...before,
        ...(cycle === 'backup'
          ? { lastBackupAt: at, lastBackupOk: ok, lastBackupError: error }
          : { lastDrillAt: at, lastDrillOk: ok, lastDrillError: error }),
        updatedAt: expect.any(String) as string,
      };

      // The mirror write works.
      const { uploader, uploads, mirrorCalls } = makeStubUploader({ upload });
      expect(await run(uploader)).toBe(ok);

      expect(uploads).toHaveLength(ok && cycle === 'backup' ? 2 : 0);
      expect(await fs.readdir(workRoot)).toEqual([]);
      const row = await readStatusRowAsMirror(db);
      expect(row).toEqual(expected);
      expect(Date.parse(row.updatedAt)).toBeGreaterThan(Date.parse(before.updatedAt));
      expect(await readMirrorError(db)).toBeNull();
      expect(mirrorCalls).toEqual([
        {
          ...row,
          lastBackupError: cycle === 'backup' ? (step ?? null) : 'encrypt',
          lastDrillError: cycle === 'drill' ? (step ?? null) : 'drill-verify',
        },
      ]);

      // The mirror write fails: the run's record is the same. By then the
      // run's files are gone: on a disk they filled, the record would fail too.
      const putStatusMirror = vi.fn(async () => {
        expect.soft(await fs.readdir(workRoot)).toEqual([]);
        return fail();
      });
      expect(await run(makeStubUploader({ upload, putStatusMirror }).uploader)).toBe(ok);

      expect(await readStatusRowAsMirror(db)).toEqual(expected);
      expect(await readMirrorError(db)).toBe(REASON);
      // The write that records the failure is not mirrored.
      expect(putStatusMirror).toHaveBeenCalledTimes(1);

      // It works again.
      await run(makeStubUploader({ upload }).uploader);
      expect(await readMirrorError(db)).toBeNull();
    });

    it.each([
      { cycle: 'backup', run: backup(() => ({ dumpSource: fail })), step: 'free-space' },
      { cycle: 'drill', run: drill({ download: fail }), step: 'drill-free-space' },
    ])('AC-913: a $cycle without the disk space it needs writes nothing', async (c) => {
      // Room for one copy of the database; a run holds a dump and a restored copy.
      const size = await db.execute(sql`SELECT pg_database_size(current_database()) AS bytes`);
      const bytes = Number((size.rows[0] as { bytes: string }).bytes);
      const real = await fs.statfs(workRoot);
      vi.spyOn(fs, 'statfs').mockResolvedValue({ ...real, bsize: 1, bavail: bytes, bfree: 1e15 });

      expect(await c.run(makeStubUploader().uploader)).toBe(false);

      const row = await readStatusRowAsMirror(db);
      expect(c.cycle === 'backup' ? row.lastBackupError : row.lastDrillError).toMatch(
        new RegExp(`^${c.step}: .*needs \\d+ MB.*${Math.floor(bytes / 1e6)} MB`),
      );
    });

    it('keeps its files readable to its own user only (#1495)', async () => {
      const modes: number[] = [];
      await backup(() => ({
        dumpSource: async (_snapshotId, file) => {
          await fs.writeFile(file, 'dump');
          modes.push((await fs.stat(path.dirname(file))).mode & 0o777);
        },
      }))(makeStubUploader().uploader);
      expect(modes).toEqual([0o700]);
    });
  });
});
