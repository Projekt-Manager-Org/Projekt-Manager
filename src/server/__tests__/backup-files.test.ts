/**
 * The files of a backup run: how a dump on disk reaches the off-site
 * store, and what happens to files a killed run left behind.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { S3Client, type PutObjectCommand } from '@aws-sdk/client-s3';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { removeLeftoverWorkDirs, withWorkDir } from '../services/backupWorkDir.js';
import { createBackupDownloader, createBackupUploader } from '../services/backupStorage.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'pm-backup-files-'));
  vi.stubEnv('TMPDIR', root);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const STORE = {
  endpoint: 'https://example.invalid',
  bucket: 'backups',
  accessKeyId: 'irrelevant',
  secretAccessKey: 'irrelevant',
  region: 'irrelevant',
};

describe('a backup upload the store interrupts (#1495)', () => {
  // The SDK repeats a failed request only while its body is in memory.
  const CONTENT = randomBytes(300_000);
  const uploader = createBackupUploader(STORE);

  /** A store that breaks off the first `failures` requests after their first bytes. */
  function storeFailing(failures: number): { received: Buffer[]; attempts: () => number } {
    const received: Buffer[] = [];
    let attempts = 0;
    vi.spyOn(S3Client.prototype, 'send').mockImplementation(async (command: unknown) => {
      const { Body, ContentLength, ContentMD5 } = (command as PutObjectCommand).input;
      attempts += 1;
      const chunks: Buffer[] = [];
      for await (const chunk of Body as Readable) {
        chunks.push(chunk as Buffer);
        if (attempts <= failures) throw new Error('503 Slow Down');
      }
      expect(ContentLength).toBe(CONTENT.length);
      expect(ContentMD5).toBe(createHash('md5').update(CONTENT).digest('base64'));
      received.push(Buffer.concat(chunks));
      return {};
    });
    return { received, attempts: () => attempts };
  }

  async function upload(): Promise<unknown> {
    const file = path.join(root, 'dump.age');
    writeFileSync(file, CONTENT);
    vi.useFakeTimers({ toFake: ['setTimeout'], shouldAdvanceTime: true, advanceTimeDelta: 1000 });
    return uploader.upload('daily/x.dump.age', file, 'application/octet-stream').catch((e) => e);
  }

  it('is repeated with the complete file', async () => {
    const store = storeFailing(1);
    expect(await upload()).toBeUndefined();
    expect(store.received).toHaveLength(1);
    expect(store.received[0]!.equals(CONTENT)).toBe(true);
  });

  it('is given up on with the reason of the last attempt', async () => {
    const store = storeFailing(Infinity);
    expect(String(await upload())).toContain('503 Slow Down');
    expect(store.attempts()).toBe(3);
  });
});

it('#1495: a download that would fill the disk the live database is on writes nothing', async () => {
  const body = Readable.from([Buffer.from('ciphertext')]);
  vi.spyOn(S3Client.prototype, 'send').mockImplementation(async () => ({
    Body: body,
    ContentLength: 400_000_000,
  }));
  // Room for the file alone.
  const real = await fs.statfs(root);
  vi.spyOn(fs, 'statfs').mockResolvedValue({ ...real, bsize: 1, bavail: 450_000_000 });

  await expect(
    createBackupDownloader(STORE).downloadDumpAndManifest('2026-04-17T02:00:12.345Z', root),
  ).rejects.toThrow('free disk space');

  expect(readdirSync(root)).toEqual([]);
  // Left open, it would hold its connection until the socket timeout.
  expect(body.destroyed).toBe(true);
});

it('AC-914: files a killed run left are deleted, and nothing else', async () => {
  // What a kill skips is the deletion at the end of the run.
  let killedRun = '';
  await withWorkDir(async (dir) => {
    killedRun = dir;
  });
  mkdirSync(killedRun);
  writeFileSync(path.join(killedRun, 'dump'), 'PGDMP');
  writeFileSync(path.join(root, 'other'), '');

  await removeLeftoverWorkDirs();

  expect(readdirSync(root)).toEqual(['other']);
});
