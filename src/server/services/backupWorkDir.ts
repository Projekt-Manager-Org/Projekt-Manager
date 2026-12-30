/**
 * Where a backup or drill run keeps its files: the dump, encrypted and not,
 * and the throwaway Postgres. They are as large as the database, so they
 * stay on disk (`/tmp` is a disk volume in docker-compose.yml), and they hold
 * its content unencrypted, so none may outlive its run (AC-914).
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { formatErrorChain } from '../format-error-chain.js';
import { logger } from '../logger.js';

/** Shared with the fetch directory of `scripts/ops/drill-backup.sh`. */
const WORK_DIR_PREFIX = 'backup-work-';

/** A stopping Postgres can still write while its directory is deleted. */
const REMOVE = { recursive: true, force: true, maxRetries: 5, retryDelay: 200 } as const;

/** Runs `work` with a new directory only this user can read, then deletes it. */
export async function withWorkDir<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), WORK_DIR_PREFIX));
  try {
    return await work(dir);
  } finally {
    // The verdict of the run stands; the next start deletes the rest.
    await fs.rm(dir, REMOVE).catch((err: unknown) => {
      logger.error({ dir, error_message: formatErrorChain(err) }, 'backup-work-dir-not-deleted');
    });
  }
}

/**
 * Deletes what killed runs left. Only for the start of the container, when
 * no other run can be using its directory.
 */
export async function removeLeftoverWorkDirs(): Promise<void> {
  const root = os.tmpdir();
  for (const name of await fs.readdir(root)) {
    if (name.startsWith(WORK_DIR_PREFIX)) await fs.rm(path.join(root, name), REMOVE);
  }
}
