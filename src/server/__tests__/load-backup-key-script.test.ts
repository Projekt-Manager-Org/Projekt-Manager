/**
 * `scripts/backup/load-backup-key.sh` — the operator loader for the
 * backup identity (docs/ops/backup/drills.md § Loading the backup key).
 *
 * Regression (#1153): a second run failed on the loaded file's mode 0400
 * and its error trap deleted the file; a rejected paste deleted it too.
 * Drills are then skipped, not failed, so only the aging badge shows it.
 *
 * AC-175: the loader writes only to tmpfs.
 *
 * Runs the real script with one line changed: `BACKUP_DIR` points at a
 * fresh directory on `/dev/shm`, so the script's own tmpfs check holds.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ageKeyPair } from '../../test/ageKeys.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SCRIPT = path.join(repoRoot, 'scripts/backup/load-backup-key.sh');
const BACKUP_DIR_LINE = 'BACKUP_DIR="/run/backup-key"';

describe('load-backup-key.sh (#1153)', () => {
  const key = ageKeyPair('pq');
  const otherKey = ageKeyPair('pq');
  let tmpfsDir: string;
  let script: string;

  function run(file: string, paste: string) {
    return spawnSync('bash', [file], {
      input: paste,
      encoding: 'utf-8',
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', BACKUP_AGE_RECIPIENT: key.recipient },
    });
  }

  /** Runs the loader; returns its exit code. */
  const load = (paste: string): number | null => run(script, paste).status;

  /** Writes the loader into `dir`, with `dir` as its target. */
  function scriptTargeting(dir: string): string {
    const source = readFileSync(SCRIPT, 'utf-8');
    expect(source.split('\n').filter((l) => l === BACKUP_DIR_LINE)).toHaveLength(1);
    const file = path.join(dir, 'load-backup-key.sh');
    writeFileSync(file, source.replace(BACKUP_DIR_LINE, `BACKUP_DIR="${dir}"`));
    return file;
  }

  /** What the directory holds besides the script copy, with content and mode. */
  function loaded() {
    return readdirSync(tmpfsDir)
      .filter((name) => name !== path.basename(script))
      .map((name) => {
        const file = path.join(tmpfsDir, name);
        return { name, content: readFileSync(file, 'utf-8'), mode: statSync(file).mode & 0o777 };
      });
  }

  beforeEach(() => {
    tmpfsDir = mkdtempSync('/dev/shm/load-backup-key-');
    script = scriptTargeting(tmpfsDir);

    expect(load(key.identity), 'precondition: the first load succeeds').toBe(0);
  });

  afterEach(() => rmSync(tmpfsDir, { recursive: true, force: true }));

  it('replaces a loaded key on a second run', () => {
    const reloaded = `# pasted with its comment line\n${key.identity}\n`;

    expect(load(reloaded)).toBe(0);

    expect(loaded()).toEqual([{ name: 'identity', content: reloaded, mode: 0o400 }]);
  });

  it.each([
    ['does not parse', 'not an identity'],
    ['is for another key pair', otherKey.identity],
  ])('keeps the loaded key when the paste %s', (_, paste) => {
    expect(load(paste)).toBe(1);

    expect(loaded()).toEqual([{ name: 'identity', content: key.identity, mode: 0o400 }]);
  });

  // By hand on the host, without the container's tmpfs mount.
  it('writes nothing to a directory that is on disk (ADR-0020)', () => {
    // node_modules is on disk in every checkout; /tmp may itself be tmpfs.
    const diskDir = mkdtempSync(path.join(repoRoot, 'node_modules', '.load-backup-key-'));
    try {
      const result = run(scriptTargeting(diskDir), key.identity);

      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/is not a tmpfs mount/);
      expect(readdirSync(diskDir)).toEqual(['load-backup-key.sh']);
    } finally {
      rmSync(diskDir, { recursive: true, force: true });
    }
  });
});
