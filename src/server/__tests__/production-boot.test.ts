/**
 * `start.ts` as a production process. It calls itself on import, so only a
 * process shows that it uses the guards and exits non-zero. The deploy's own
 * check: `deploy-preflight-cli.test.ts`.
 *
 * No database: its address refuses connections, so a start that passes the
 * checks before it ends there, with `REACHED_DATABASE` and exit code 1 too.
 */

import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import webpush from 'web-push';
import { describe, expect, it, type TestContext } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
/** Not the temp directory, which some systems keep in memory. */
const ON_DISK = path.join(repoRoot, 'node_modules');
const REACHED_DATABASE = 'ECONNREFUSED';
const RECIPIENT = `age1pq1${'q'.repeat(1952)}`;

const PRODUCTION: Record<string, string> = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://pm:9f2c51@127.0.0.1:1/projekt_manager',
  TRUSTED_PROXY_CIDRS: '172.16.0.0/16',
  STORAGE_ENDPOINT: 'https://s3.example.invalid',
  STORAGE_ACCESS_KEY: 'ak',
  STORAGE_SECRET_KEY: 'sk',
  STORAGE_REGION: 'eu-central-003',
  BINARY_AGE_RECIPIENT: RECIPIENT,
  BACKUP_STORAGE_ACCESS_KEY: 'ak',
  BACKUP_STORAGE_SECRET_KEY: 'sk',
  BACKUP_STORAGE_ENDPOINT: 'https://s3.example.invalid',
  BACKUP_STORAGE_BUCKET: 'backups',
  BACKUP_STORAGE_REGION: 'eu-central-003',
  BACKUP_AGE_RECIPIENT: RECIPIENT,
};

function stagingDirIn(parent: string, { onTestFinished }: TestContext): string {
  const dir = mkdtempSync(path.join(parent, 'pm-boot-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Starts with exactly `env`, nothing of the test's own. */
function run(env: Record<string, string>): Promise<{ exitCode: number; output: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      ['--import', 'tsx', 'src/server/start.ts'],
      { cwd: repoRoot, env: { PATH: process.env.PATH ?? '', ...env }, timeout: 25_000 },
      (_err, stdout, stderr) =>
        resolve({ exitCode: child.exitCode ?? -1, output: `${stdout}\n${stderr}` }),
    );
  });
}

/** Every line of `output`; throws on one that is not JSON. */
function logLines(output: string): Record<string, unknown>[] {
  return output
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe.concurrent('production start', { timeout: 30_000 }, () => {
  it('AC-773: refuses to start with the takeout staging directory in memory', async (ctx) => {
    const dir = stagingDirIn('/dev/shm', ctx);
    const { exitCode, output } = await run({ ...PRODUCTION, TAKEOUT_STAGING_DIR: dir });
    expect(exitCode).toBe(1);
    expect(output).toContain(`Refusing to start: TAKEOUT_STAGING_DIR (${dir})`);
    expect(output).not.toContain(REACHED_DATABASE);
  });

  it('AC-230: writes one manifest line with every feature and its state', async (ctx) => {
    const { output } = await run({
      ...PRODUCTION,
      TAKEOUT_STAGING_DIR: stagingDirIn(ON_DISK, ctx),
      VAPID_PRIVATE_KEY: webpush.generateVAPIDKeys().privateKey,
      VAPID_SUBJECT: 'mailto:ops@example.invalid',
      BOOTSTRAP_ADMIN_USERNAME: 'admin',
    });
    expect(output).toContain(REACHED_DATABASE);
    expect(logLines(output).filter((l) => l.msg === 'config-feature-manifest')).toEqual([
      {
        level: 'info',
        time: expect.any(String),
        msg: 'config-feature-manifest',
        event: 'config-feature-manifest',
        features: {
          push: { state: 'enabled' },
          llm: { state: 'disabled', reason: 'OPENROUTER_API_KEY is not set' },
          alarm: { state: 'disabled', reason: 'ALARM_PING_URL is not set' },
          'admin-bootstrap': {
            state: 'disabled',
            reason: 'BOOTSTRAP_ADMIN_PASSWORD is not set',
          },
          backup: { state: 'enabled' },
        },
      },
    ]);
  });

  it('#1589: every line is JSON with level and time, and the last one says why it ended', async (ctx) => {
    const { output } = await run({
      ...PRODUCTION,
      TAKEOUT_STAGING_DIR: stagingDirIn(ON_DISK, ctx),
    });
    const lines = logLines(output);
    for (const line of lines) {
      expect(line).toMatchObject({
        level: expect.stringMatching(/^(info|warn|error|fatal)$/),
        time: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/),
        msg: expect.any(String),
      });
    }
    expect(lines.at(-1)).toMatchObject({
      level: 'fatal',
      msg: 'start-failed',
      error_message: expect.stringContaining(REACHED_DATABASE),
    });
  });
});
