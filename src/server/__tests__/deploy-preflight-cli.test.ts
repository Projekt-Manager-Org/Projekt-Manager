/**
 * The configuration check of `scripts/deploy.sh`, run as the deploy runs it:
 * `docker-compose.yml` builds the app's environment from the operator's
 * values, and the check's own process gets that environment.
 */

import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const RECIPIENT = `age1pq1${'q'.repeat(1952)}`;

/** What the operator sets, all valid. Port 1 refuses connections. */
const OPERATOR = {
  APP_IMAGE_TAG: 'sha-test',
  DOMAIN: 'pm.example.invalid',
  POSTGRES_PASSWORD: 'long-random-database-password',
  CLOUDFLARE_API_TOKEN: 'token',
  STORAGE_ENDPOINT: 'http://127.0.0.1:1',
  STORAGE_REGION: 'eu-central-003',
  STORAGE_BUCKET: 'pm',
  STORAGE_ACCESS_KEY: 'ak',
  STORAGE_SECRET_KEY: 'sk',
  BACKUP_STORAGE_BUCKET: 'pm-backup',
  BACKUP_STORAGE_ACCESS_KEY: 'ak',
  BACKUP_STORAGE_SECRET_KEY: 'sk',
  BACKUP_AGE_RECIPIENT: RECIPIENT,
  BINARY_AGE_RECIPIENT: RECIPIENT,
};

async function deployCheck(
  change: Partial<Record<keyof typeof OPERATOR | 'TAKEOUT_STAGING_DIR', string>>,
): Promise<{ exitCode: number; out: string; err: string; output: string }> {
  const PATH = process.env.PATH ?? '';
  const { stdout } = await promisify(execFile)(
    'docker',
    'compose --env-file /dev/null -f docker-compose.yml config --format json'.split(' '),
    { cwd: repoRoot, env: { PATH, ...OPERATOR, ...change } },
  );
  const { services } = JSON.parse(stdout) as {
    services: { app: { environment: Record<string, string> } };
  };
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      ['--import', 'tsx', 'src/server/deploy-preflight-cli.ts'],
      { cwd: repoRoot, env: { PATH, ...services.app.environment } },
      (_err, out, err) =>
        resolve({ exitCode: child.exitCode ?? -1, out, err, output: `${out}\n${err}` }),
    );
  });
}

describe.concurrent('deploy check', { timeout: 30_000 }, () => {
  it('AC-231: names every storage value left empty', async () => {
    const names = [
      'STORAGE_ENDPOINT',
      'STORAGE_REGION',
      'STORAGE_BUCKET',
      'STORAGE_ACCESS_KEY',
      'STORAGE_SECRET_KEY',
    ] as const;
    const { exitCode, output } = await deployCheck(
      Object.fromEntries(names.map((name) => [name, ''])),
    );
    expect(exitCode).toBe(1);
    for (const name of names) expect(output).toMatch(new RegExp(`(?<!BACKUP_)${name}\\b`));
  });

  it('AC-231: refuses the database password of .env.example, without printing it', async () => {
    const { exitCode, output } = await deployCheck({ POSTGRES_PASSWORD: 'changeme' });
    expect(exitCode).toBe(1);
    expect(output).toContain('POSTGRES_PASSWORD');
    expect(output).not.toContain('changeme');
  });

  it('AC-231: refuses a database password that breaks the URL, without printing it', async () => {
    const { exitCode, output } = await deployCheck({ POSTGRES_PASSWORD: 'kR3v/9xQ' });
    expect(exitCode).toBe(1);
    expect(output).toContain('POSTGRES_PASSWORD');
    expect(output).not.toContain('9xQ');
  });

  it('AC-773: refuses a takeout staging directory in memory', async ({ onTestFinished }) => {
    const dir = mkdtempSync('/dev/shm/pm-deploy-check-');
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const { exitCode, output } = await deployCheck({ TAKEOUT_STAGING_DIR: dir });
    expect(exitCode).toBe(1);
    expect(output).toContain(`TAKEOUT_STAGING_DIR (${dir})`);
  });

  // The journal marks every stderr line of a container as an error.
  it('#1589: prints results to stdout, only the failure to stderr', async ({ onTestFinished }) => {
    const dir = mkdtempSync(path.join(repoRoot, 'node_modules/.pm-deploy-check-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const { out, err } = await deployCheck({ TAKEOUT_STAGING_DIR: dir });
    expect(out).toMatch(/env validation OK[^]*probe-staging: OK/);
    expect(err).toMatch(/^deploy-preflight: FAILED:\nprobe-storage: FAILED/);
  });
});
