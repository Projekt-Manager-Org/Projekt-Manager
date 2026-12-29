/**
 * `backup-runner list | fetch | verify` — the operator-side subcommands
 * the workstation drill and the disaster-recovery restore run inside the
 * deployed backup image (#1241).
 *
 * They exist so the workstation path checks a backup with the production
 * code — the same manifest comparison the in-container drill runs —
 * instead of a hand-copied query, and needs no S3 client on the
 * workstation. They run without a database or app configuration: only
 * the storage values `list` and `fetch` need.
 *
 * The downloader and the ephemeral-Postgres verify are stubbed; the
 * real `verify` runs in `scripts/backup/verify-roundtrip.sh`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  S3Client,
  GetObjectCommand,
  ListObjectsV2Command,
  type ListObjectsV2CommandOutput,
} from '@aws-sdk/client-s3';
import { runOperatorCommand, type OperatorDeps } from '../services/backupOperator.js';
import { createBackupDownloader, type BackupDownloader } from '../services/backupStorage.js';
import type { Manifest } from '../services/backup.js';

const STORAGE_ENV = {
  BACKUP_STORAGE_ENDPOINT: 'https://s3.example.invalid',
  BACKUP_STORAGE_REGION: 'eu-central-003',
  BACKUP_STORAGE_BUCKET: 'backups',
  BACKUP_STORAGE_ACCESS_KEY: 'ak',
  BACKUP_STORAGE_SECRET_KEY: 'storage-secret-value',
};

const OLDER = '2026-04-16T02:00:00.000Z';
const NEWER = '2026-04-17T14:00:00.000Z';
const ORPHAN = '2026-04-18T02:00:00.000Z';

const MANIFEST: Manifest = {
  customers: { rowCount: 2, checksum: 'aaa' },
  projects: { rowCount: 5, checksum: 'bbb' },
};

let dir: string;
let out: string[];
let err: string[];

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'backup-operator-'));
  out = [];
  err = [];
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** A downloader writing one dump/manifest pair per stem, content = key name. */
function fakeDownloader(stems: string[], fetched: string[]): BackupDownloader {
  const download = async (stem: string, into: string) => {
    fetched.push(stem);
    const write = (name: string) => {
      writeFileSync(path.join(into, name), `daily/${name}`);
      return path.join(into, name);
    };
    return {
      dump: write(`${stem}.dump.age`),
      manifest: write(`${stem}.manifest.json.age`),
      key: stem,
    };
  };
  return {
    listStems: async () => [...stems],
    downloadLatestDumpAndManifest: async (into) => {
      if (stems.length === 0) throw new Error('no backup artifacts found under daily/ prefix');
      return download([...stems].sort().at(-1)!, into);
    },
    downloadDumpAndManifest: download,
  };
}

/** No storage values unless a test passes them: `verify` must run without. */
function deps(overrides: Partial<OperatorDeps> = {}): OperatorDeps {
  return {
    env: {},
    downloader: () => fakeDownloader([OLDER, NEWER], []),
    verifyManifest: async () => MANIFEST,
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    ...overrides,
  };
}

function writeArtifact(manifest: unknown): { dump: string; manifest: string } {
  const dumpPath = path.join(dir, 'x.dump');
  const manifestPath = path.join(dir, 'x.manifest.json');
  writeFileSync(dumpPath, 'PGDMP-fake');
  writeFileSync(manifestPath, typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
  return { dump: dumpPath, manifest: manifestPath };
}

describe('backup-runner verify (#1241)', () => {
  it('exits 0 when the restored dump reproduces its manifest', async () => {
    const files = writeArtifact(MANIFEST);
    const restored: string[] = [];
    const code = await runOperatorCommand(
      ['verify', files.dump, files.manifest],
      deps({
        verifyManifest: async (dumpFile) => {
          restored.push(dumpFile);
          return MANIFEST;
        },
      }),
    );
    expect(code).toBe(0);
    expect(restored).toEqual([files.dump]);
  });

  it('exits 1 naming the first diverging table', async () => {
    const files = writeArtifact({ ...MANIFEST, projects: { rowCount: 5, checksum: 'zzz' } });
    const code = await runOperatorCommand(['verify', files.dump, files.manifest], deps());
    expect(code).toBe(1);
    expect(err.join('')).toMatch(/projects/);
  });

  it('exits 1 on a manifest that is not a manifest', async () => {
    const files = writeArtifact('{"customers": 3}');
    const code = await runOperatorCommand(['verify', files.dump, files.manifest], deps());
    expect(code).toBe(1);
  });

  it('exits 1 with the reason when the restore fails', async () => {
    const files = writeArtifact(MANIFEST);
    const code = await runOperatorCommand(
      ['verify', files.dump, files.manifest],
      deps({
        verifyManifest: async () => {
          throw new Error('pg_restore: input file is too short');
        },
      }),
    );
    expect(code).toBe(1);
    expect(err.join('')).toMatch(/pg_restore: input file is too short/);
  });

  it('exits 2 without both paths', async () => {
    expect(await runOperatorCommand(['verify', path.join(dir, 'only-one')], deps())).toBe(2);
  });
});

describe('backup-runner list (#1241)', () => {
  it('prints every backup timestamp, oldest first', async () => {
    const code = await runOperatorCommand(
      ['list'],
      deps({ env: STORAGE_ENV, downloader: () => fakeDownloader([NEWER, OLDER], []) }),
    );
    expect(code).toBe(0);
    expect(out.join('').trim().split('\n')).toEqual([OLDER, NEWER]);
  });
});

describe('backup-runner fetch (#1241)', () => {
  it('writes the newest encrypted pair into the directory and prints its timestamp', async () => {
    const fetched: string[] = [];
    const code = await runOperatorCommand(
      ['fetch', dir],
      deps({ env: STORAGE_ENV, downloader: () => fakeDownloader([NEWER, OLDER], fetched) }),
    );
    expect(code).toBe(0);
    expect(fetched).toEqual([NEWER]);
    expect(out.join('').trim()).toBe(NEWER);
    expect(readdirSync(dir).sort()).toEqual([`${NEWER}.dump.age`, `${NEWER}.manifest.json.age`]);
    expect(readFileSync(path.join(dir, `${NEWER}.dump.age`), 'utf-8')).toBe(
      `daily/${NEWER}.dump.age`,
    );
  });

  it('fetches the backup --ts names', async () => {
    const fetched: string[] = [];
    const code = await runOperatorCommand(
      ['fetch', dir, '--ts', OLDER],
      deps({ env: STORAGE_ENV, downloader: () => fakeDownloader([NEWER, OLDER], fetched) }),
    );
    expect(code).toBe(0);
    expect(fetched).toEqual([OLDER]);
  });

  it('refuses a --ts that is not a backup timestamp, before any download', async () => {
    const fetched: string[] = [];
    for (const ts of ['../status/latest', '2026-04-17', `${NEWER}/x`, `x/${NEWER}`]) {
      const code = await runOperatorCommand(
        ['fetch', dir, '--ts', ts],
        deps({ env: STORAGE_ENV, downloader: () => fakeDownloader([NEWER], fetched) }),
      );
      expect(code, ts).toBe(2);
    }
    expect(fetched).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('exits 1 when there is no backup', async () => {
    const code = await runOperatorCommand(
      ['fetch', dir],
      deps({ env: STORAGE_ENV, downloader: () => fakeDownloader([], []) }),
    );
    expect(code).toBe(1);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('names a missing storage value and never prints the secret', async () => {
    const env: Record<string, string> = { ...STORAGE_ENV };
    delete env.BACKUP_STORAGE_BUCKET;
    const code = await runOperatorCommand(['fetch', dir], deps({ env }));
    expect(code).toBe(2);
    expect(err.join('')).toMatch(/BACKUP_STORAGE_BUCKET/);
    expect(out.join('') + err.join('')).not.toContain(STORAGE_ENV.BACKUP_STORAGE_SECRET_KEY);
  });
});

describe('Backup downloader by timestamp (#1241)', () => {
  // Paging is covered by backup-drill-latest.test.ts.
  it('lists only backup timestamps and downloads one named pair', async () => {
    const keys = [
      `daily/${NEWER}.dump.age`,
      `daily/${NEWER}.manifest.json.age`,
      `daily/${OLDER}.dump.age`,
      `daily/${OLDER}.manifest.json.age`,
      // A manifest without its dump is no backup.
      `daily/${ORPHAN}.manifest.json.age`,
      // Nor is a stray object, though it would sort last.
      'daily/test.dump.age',
    ];
    const fetched: string[] = [];
    vi.spyOn(S3Client.prototype, 'send').mockImplementation(async (command: unknown) => {
      if (command instanceof ListObjectsV2Command) {
        return {
          Contents: keys.map((Key) => ({ Key })),
          IsTruncated: false,
        } satisfies Partial<ListObjectsV2CommandOutput>;
      }
      if (command instanceof GetObjectCommand) {
        const key = command.input.Key!;
        fetched.push(key);
        return { Body: Readable.from([key]) };
      }
      throw new Error(`unexpected command ${String(command)}`);
    });

    const downloader = createBackupDownloader({
      endpoint: STORAGE_ENV.BACKUP_STORAGE_ENDPOINT,
      bucket: STORAGE_ENV.BACKUP_STORAGE_BUCKET,
      accessKeyId: STORAGE_ENV.BACKUP_STORAGE_ACCESS_KEY,
      secretAccessKey: STORAGE_ENV.BACKUP_STORAGE_SECRET_KEY,
      region: STORAGE_ENV.BACKUP_STORAGE_REGION,
    });
    expect((await downloader.listStems()).sort()).toEqual([OLDER, NEWER]);
    const artifact = await downloader.downloadDumpAndManifest(OLDER, dir);
    expect(fetched.sort()).toEqual([`daily/${OLDER}.dump.age`, `daily/${OLDER}.manifest.json.age`]);
    expect(readFileSync(artifact.dump, 'utf-8')).toBe(`daily/${OLDER}.dump.age`);
    expect(readFileSync(artifact.manifest, 'utf-8')).toBe(`daily/${OLDER}.manifest.json.age`);
  });
});
