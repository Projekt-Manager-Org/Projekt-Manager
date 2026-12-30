/**
 * The programs a backup or drill run drives, each replaced on PATH by a
 * stand-in that misbehaves: `pg_dump`, `age`, `initdb`, `pg_restore` and
 * the throwaway `postgres`. What the real ones do:
 * `scripts/backup/verify-roundtrip.sh`.
 *
 *   - AC-345 [crit]: a program that hangs is stopped and the reason says so.
 *   - AC-167, AC-346 [crit]: one that is missing or exits early fails the
 *     step with its own reason.
 *   - AC-914 [crit]: a failed check of a dump leaves no throwaway database.
 *   - AC-620 [crit]: the database password it prints does not come back.
 *   - AC-168, AC-616 [crit]: the service's two handlers.
 *
 * That a run records a failed step: `backup-status.test.ts`.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

import { validateEnvRuntime } from '../config/env.js';
import { createDatabase, type Database } from '../db/connection.js';
import { ageDecrypt, buildHandlers } from '../backup-runner.js';
import { logger } from '../logger.js';
import { ageEncrypt, pgDumpSource } from '../services/backup.js';
import { ephemeralPgVerify } from '../services/ephemeralPg.js';

const migrationsFolder = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../db/migrations',
);

const PASSWORD = 'hunter2';
/** Above every program's limit, well inside the three hours to the next run. */
const LIMIT_MS = 60 * 60_000;

/** Answers each message of the Postgres protocol with "login ok, ready". */
const READY_POSTGRES = `#!${process.execPath}
const [dir, port] = ['-k', '-p'].map((flag) => process.argv[process.argv.indexOf(flag) + 1]);
const ready = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0, 0x5a, 0, 0, 0, 5, 0x49]);
require('node:net')
  .createServer((socket) => {
    socket.on('error', () => {});
    socket.on('data', () => socket.write(ready));
  })
  .listen(dir + '/.s.PGSQL.' + port);
`;

let binDir: string;
/** Where the throwaway Postgres puts its files; nothing else does. */
let workRoot: string;

beforeEach(() => {
  binDir = mkdtempSync(path.join(os.tmpdir(), 'pm-tools-'));
  // Nothing else on PATH: a program without a stand-in is a missing one.
  vi.stubEnv('PATH', binDir);
  workRoot = path.join(binDir, 'work');
  mkdirSync(workRoot);
  vi.stubEnv('TMPDIR', workRoot);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(binDir, { recursive: true, force: true });
});

function install(program: string, source: string): void {
  const file = path.join(binDir, program);
  writeFileSync(file, source);
  chmodSync(file, 0o755);
}

/** A shell stand-in that ignores SIGTERM; it leaves `<program>.started` behind. */
function standIn(program: string, body: string): void {
  install(program, `#!/bin/sh\nPATH=/usr/bin:/bin\ntrap '' TERM\n: > "$0.started"\n${body}\n`);
}

/** Runs `call` and, once `program` hangs, lets the time limits pass. */
async function pastLimits(program: string, call: () => Promise<unknown>): Promise<unknown> {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'Date'],
    shouldAdvanceTime: true,
  });
  const settled = call().then(
    () => new Error('succeeded'),
    (err: unknown) => err,
  );
  await vi.waitFor(() => expect(existsSync(path.join(binDir, `${program}.started`))).toBe(true));
  await vi.advanceTimersByTimeAsync(LIMIT_MS);
  return settled;
}

interface Step {
  /** How the reason names the program. */
  name: string;
  program: string;
  call: () => Promise<unknown>;
  /** The programs before it work. */
  before?: () => void;
}
const IN = '/nonexistent/in';
const OUT = '/nonexistent/out';
const dump = () => pgDumpSource(`postgresql://pm:${PASSWORD}@db/pm`)('00000003-0000001B-1', OUT);
const verify = () => ephemeralPgVerify()(IN);

const STEPS: Step[] = [
  { name: 'pg_dump', program: 'pg_dump', call: dump },
  { name: 'initdb', program: 'initdb', call: verify },
  { name: 'age', program: 'age', call: () => ageEncrypt('age1pq1recipient')(IN, OUT) },
  {
    name: 'age -d',
    program: 'age',
    call: () => ageDecrypt(IN, '/run/backup-key/identity', OUT),
  },
  {
    name: 'pg_restore',
    program: 'pg_restore',
    call: verify,
    before: () => {
      standIn('initdb', 'exit 0');
      install('postgres', READY_POSTGRES);
    },
  },
];

it.each(STEPS)('AC-167: $name missing fails its step', async ({ program, call, before }) => {
  before?.();
  await expect(call()).rejects.toThrow(new RegExp(`${program}.*ENOENT`));
});

it.each(STEPS)(
  'AC-167, AC-346, AC-914: $name exiting with an error fails its step and leaves no files',
  async ({ name, program, call, before }) => {
    before?.();
    standIn(program, 'echo partial; echo "no space left" >&2; exit 3');

    await expect(call()).rejects.toThrow(new RegExp(`^${name} exited .*3: no space left$`));
    expect(readdirSync(workRoot)).toEqual([]);
  },
);

it.each(STEPS)(
  'AC-345: $name hanging is stopped and the time limit is the reason',
  async ({ name, program, call, before }) => {
    before?.();
    standIn(program, 'sleep 25');

    expect(String(await pastLimits(program, call))).toContain(`${name} exceeded its`);
  },
);

it('AC-345: a throwaway Postgres that does not start fails its step with the reason', async () => {
  standIn('initdb', 'exit 0');
  await expect(verify()).rejects.toThrow('spawn postgres ENOENT');

  standIn('postgres', 'echo "no space left" >&2; exit 1');
  await expect(verify()).rejects.toThrow(/exited early .*: no space left$/);
});

it('AC-345, AC-914: a throwaway Postgres that never gets ready is given up on, stopped and removed', async () => {
  standIn('initdb', 'exit 0');
  standIn('postgres', 'echo $$ > "$0.pid"\nexec sleep 25');

  expect(String(await pastLimits('postgres', verify))).toContain('did not become ready');

  const pid = Number(readFileSync(path.join(binDir, 'postgres.pid'), 'utf-8'));
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow('ESRCH'));
  expect(readdirSync(workRoot)).toEqual([]);
});

it('AC-620: the database password pg_dump prints is not in the reason', async () => {
  standIn(
    'pg_dump',
    'echo "refused: $PGPASSWORD, postgresql://$PGUSER:$PGPASSWORD@$PGHOST" >&2; exit 1',
  );

  const reason = String(await dump().catch((err: unknown) => err));
  expect(reason).toContain('refused: <redacted>');
  expect(reason).not.toContain(PASSWORD);
});

describe("the service's backup and drill", () => {
  let db: Database;
  let pool: pg.Pool;
  /** Each line's level and what it was called with. */
  let log: [level: string, ...args: unknown[]][];

  beforeAll(async () => {
    ({ db, pool } = createDatabase());
    await migrate(db, { migrationsFolder });
  });
  afterAll(() => pool.end());

  beforeEach(() => {
    log = [];
    for (const level of ['info', 'error'] as const) {
      vi.spyOn(logger, level).mockImplementation((...args: unknown[]) => {
        log.push([level, ...args]);
      });
    }
  });

  /** Wired as in production, with a store that is not there. */
  const handlers = (identityPath: string) =>
    buildHandlers(
      { ...validateEnvRuntime(), BACKUP_AGE_IDENTITY_PATH: identityPath },
      {
        storage: {
          endpoint: 'http://127.0.0.1:1',
          bucket: 'none',
          accessKeyId: 'none',
          secretAccessKey: 'none',
          region: 'none',
        },
        recipient: 'age1pq1recipient',
      },
      db,
    );

  it('AC-616: the backup handler runs a backup, whose failure ends that run alone', async () => {
    standIn('pg_dump', 'echo "no server" >&2; exit 1');

    expect(await handlers('/run/backup-key/identity').backupHandler()).toBe(1);
    expect(log).toEqual([
      [
        'error',
        expect.objectContaining({
          error_message: expect.stringMatching(/^source-capture: pg_dump .*: no server/),
        }),
        'backup-run-failed',
      ],
    ]);
  });

  it('AC-168, AC-616: the drill handler runs a drill; one skipped for its key is no error', async () => {
    expect(await handlers('/run/backup-key/not-loaded').drillHandler()).toBe(0);
    expect(log).toEqual([['info', { reason: 'key-absent' }, 'backup-drill-skipped']]);
  });

  it('AC-346: a drill that throws ends that run alone', async () => {
    // Refused before the drill starts: a key outside its tmpfs directory.
    expect(await handlers('/etc/hostname').drillHandler()).toBe(1);
    expect(log).toEqual([['error', { error_message: expect.any(String) }, 'backup-drill-failed']]);
  });
});
