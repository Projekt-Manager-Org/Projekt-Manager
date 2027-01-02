/**
 * The outside alarm (#419): what is sent to the alarm service, when, and what
 * happens when it cannot be delivered. A local HTTP server stands in for the
 * service and for the health check.
 */

import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scheduledJobs } from 'croner';
import { buildHandlers, scheduleSubcommand, type BackupConfig } from '../backup-runner.js';
import { envSchema, type Env } from '../config/env.js';
import { STORAGE_CONFIG } from '../config/index.js';
import type { Database } from '../db/connection.js';
import { logger } from '../logger.js';
import { createSignalSender, SEND_LIMITS } from '../services/alarmSignal.js';
import { runBackup } from '../services/backup.js';
import { HEALTH_LIMIT_MS, reportServer } from '../services/serverSignal.js';
import { useTimezone } from '../../test/timezone.js';

vi.mock('../services/backup.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/backup.js')>()),
  runBackup: vi.fn(),
}));
vi.mock('../services/backupStorageProbe.js', () => ({ probeBackupStorage: async () => {} }));
vi.mock('../services/backupWorkDir.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/backupWorkDir.js')>()),
  removeLeftoverWorkDirs: async () => {},
}));

const PING_KEY = 'aZ3_secret-ping-key';
const UNUSED_ENV = { DATABASE_URL: 'postgres://unused' };
const UNUSED_BACKUP: BackupConfig = {
  storage: {
    endpoint: 'http://127.0.0.1:1',
    bucket: 'none',
    accessKeyId: 'none',
    secretAccessKey: 'none',
    region: 'none',
  },
  recipient: 'age1pq1recipient',
};
const LIMITS = { attempts: 3, timeoutMs: 200, pauseMs: 1 };

type Answer = (response: ServerResponse, request: IncomingMessage) => void;
const answer =
  (status: number, body: string): Answer =>
  (response) =>
    void response.writeHead(status).end(body);
const noAnswer: Answer = () => {};
const brokenConnection: Answer = (response) => void response.destroy();

let server: Server;
let origin: string;
/** One per request; the last one goes on for the rest. */
let answers: Answer[];
let requests: string[];
/** Each line's level, and what it was called with. */
let log: [level: string, ...args: unknown[]][];

beforeEach(async () => {
  answers = [answer(200, 'OK')];
  requests = [];
  server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    const next = answers.length > 1 ? answers.shift()! : answers[0]!;
    next(response, request);
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  log = [];
  for (const level of ['info', 'warn', 'error'] as const) {
    vi.spyOn(logger, level).mockImplementation((...args: unknown[]) => {
      log.push([level, ...args]);
    });
  }
});

afterEach(() => {
  server.closeAllConnections();
  server.close();
  vi.restoreAllMocks();
});

const sender = () => createSignalSender({ ALARM_PING_URL: `${origin}/${PING_KEY}` }, LIMITS);

describe('AC-972: a signal to the alarm service', () => {
  it('goes to the address of its check, once, and logs nothing', async () => {
    await sender()('backup');

    expect(requests).toEqual([`POST /${PING_KEY}/backup`]);
    expect(log).toEqual([]);
  });

  it.each([
    ['a broken connection', brokenConnection],
    ['no answer', noAnswer],
    ['an error of the service', answer(502, 'Bad Gateway')],
  ])('is sent again after %s', async (_, failure) => {
    answers = [failure, failure, answer(200, 'OK')];

    await sender()('server');

    expect(requests).toHaveLength(3);
    expect(log).toEqual([]);
  });

  it.each([
    ['a broken connection', brokenConnection, /^server: fetch failed/],
    ['no answer', noAnswer, /^server: .*timeout/],
    ['an error of the service', answer(502, 'Bad Gateway'), /^server: 502 Bad Gateway$/],
  ])('is given up on, and logged as an error, when %s lasts', async (_, failure, logged) => {
    answers = [failure];

    await expect(sender()('server')).resolves.toBeUndefined();

    expect(requests).toHaveLength(LIMITS.attempts);
    expect(log).toEqual([
      ['error', { error_message: expect.stringMatching(logged) }, 'alarm-signal-failed'],
    ]);
  });

  // What the service answered on 2027-01-02 to a wrong ping key or name, to an
  // address of the wrong kind, and to a check's own address once it is gone;
  // the others are in its documentation.
  it.each([
    [404, 'not found'],
    [400, 'invalid url format'],
    [200, 'OK (not found)'],
    [200, 'OK (rate limited)'],
    [409, 'ambiguous slug'],
    [429, 'rate limit exceeded'],
  ])('answered with "%s %s" is an error, and not sent again', async (status, body) => {
    answers = [answer(status, body)];

    await sender()('server');

    expect(requests).toHaveLength(1);
    expect(log).toEqual([
      ['error', { error_message: `server: ${status} ${body}` }, 'alarm-signal-failed'],
    ]);
  });

  it('never logs the ping key or a part of it, even if the answer repeats it', async () => {
    answers = [
      (response, request) =>
        answer(404, `this is no page: ${request.url!.repeat(20)}`)(response, request),
    ];

    await sender()('server');

    expect(JSON.stringify(log)).toContain('no page');
    expect(JSON.stringify(log)).not.toContain(PING_KEY.slice(0, 4));
  });

  it('ends within a minute', () => {
    const { attempts, timeoutMs, pauseMs } = SEND_LIMITS;
    expect(attempts * timeoutMs + (attempts - 1) * pauseMs).toBeLessThan(60_000);
  });
});

describe('AC-970: the signal `server`', () => {
  const health = (db: string, storage: string) =>
    JSON.stringify({ status: 'degraded', checks: { db, storage } });

  it.each([
    ['everything works', answer(200, health('ok', 'ok'))],
    ['only the object storage is gone', answer(503, health('ok', 'fail'))],
  ])('is sent when %s', async (_, healthAnswer) => {
    answers = [healthAnswer];
    const sendSignal = vi.fn();

    await reportServer(`${origin}/api/health`, sendSignal);

    expect(requests).toEqual(['GET /api/health']);
    expect(sendSignal.mock.calls).toEqual([['server']]);
    expect(log).toEqual([]);
  });

  it.each([
    ['the database is gone', answer(503, health('fail', 'ok')), /503/],
    ['the proxy answers for an app that is down', answer(502, ''), /502/],
    ['something else answers', answer(200, '<!doctype html>'), /200/],
    ['nobody answers', noAnswer, /timeout/],
    ['the connection breaks', brokenConnection, /fetch failed/],
  ])('is not sent, and the reason logged, when %s', async (_, healthAnswer, reason) => {
    answers = [healthAnswer];
    const sendSignal = vi.fn();

    await reportServer(`${origin}/api/health`, sendSignal, 200);

    expect(sendSignal).not.toHaveBeenCalled();
    expect(log).toEqual([
      ['warn', { error_message: expect.stringMatching(reason) }, 'server-signal-withheld'],
    ]);
  });

  it('waits for the answer longer than the app waits for a silent object storage', () => {
    // Three attempts with pauses between them, see `requestTimeoutMs`.
    const appWaitsMs = 3 * STORAGE_CONFIG.requestTimeoutMs + 10_000;
    expect(HEALTH_LIMIT_MS).toBeGreaterThan(appWaitsMs);
  });

  describe('sent by the backup service', () => {
    const PING_URL = `https://alarm.example.test/${PING_KEY}`;
    const HEALTH_URL = 'https://pm.example.test/api/health';
    let fetched: string[];

    beforeEach(() => {
      fetched = [];
      vi.stubGlobal('fetch', async (url: string) => {
        fetched.push(url);
        return new Response(url === HEALTH_URL ? health('ok', 'ok') : 'OK');
      });
      // Its handlers for the end of the container would outlive the test.
      vi.spyOn(process, 'on').mockReturnThis();
      vi.mocked(runBackup).mockReset();
      vi.useFakeTimers({ now: new Date('2026-06-01T10:30:30Z') });
    });
    afterEach(() => {
      for (const job of [...scheduledJobs]) job.stop();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    /** What the container runs; it never returns. */
    const startService = (ALARM_PING_URL?: string) =>
      void scheduleSubcommand(
        { ...UNUSED_ENV, DOMAIN: 'pm.example.test', ALARM_PING_URL } as Env,
        UNUSED_BACKUP,
      );

    it('every minute, also while a backup runs', async () => {
      vi.mocked(runBackup).mockReturnValue(new Promise(() => {}));

      startService(PING_URL);
      await vi.waitFor(() => expect(scheduledJobs).not.toHaveLength(0));
      void scheduledJobs.find(({ name }) => name !== 'server-signal')!.trigger();
      await vi.advanceTimersByTimeAsync(3 * 60_000);

      expect(runBackup).toHaveBeenCalledTimes(1);
      const everyMinute = [HEALTH_URL, `${PING_URL}/server`];
      expect(fetched).toEqual([...everyMinute, ...everyMinute, ...everyMinute]);
    });

    describe('when the clocks go back', () => {
      useTimezone('Europe/Berlin'); // as in the container

      it('every minute of the hour that comes twice', async () => {
        vi.setSystemTime(new Date('2026-10-25T00:58:30Z'));

        startService(PING_URL);
        await vi.advanceTimersByTimeAsync(5 * 60_000);

        expect(fetched.filter((url) => url === `${PING_URL}/server`)).toHaveLength(5);
      });
    });

    it('not at all without the setting, which the log says once', async () => {
      startService();
      await vi.advanceTimersByTimeAsync(3 * 60_000);

      expect(fetched).toEqual([]);
      expect(log.filter((line) => line.at(-1) === 'alarm-disabled')).toEqual([
        ['info', { reason: 'ALARM_PING_URL is not set' }, 'alarm-disabled'],
      ]);
    });
  });
});

describe('AC-971: the signal `backup`', () => {
  /** As `run` and `schedule` use it. */
  const runBackupHandler = (ALARM_PING_URL: string | undefined) =>
    buildHandlers(
      { ...UNUSED_ENV, ALARM_PING_URL } as Env,
      UNUSED_BACKUP,
      {} as Database,
    ).backupHandler();
  const succeeded = {
    ok: true,
    uploadedKeys: { dump: 'dump', manifest: 'manifest' },
  } as Awaited<ReturnType<typeof runBackup>>;

  it('is sent after a backup that succeeded', async () => {
    vi.mocked(runBackup).mockResolvedValue(succeeded);

    expect(await runBackupHandler(`${origin}/${PING_KEY}`)).toBe(0);
    expect(requests).toEqual([`POST /${PING_KEY}/backup`]);
  });

  it.each([
    ['failed', () => Promise.resolve({ ok: false, error: 'no server' } as const)],
    ['broke off', () => Promise.reject(new Error('no server'))],
  ])('is not sent after a backup that %s', async (_, outcome) => {
    vi.mocked(runBackup).mockImplementation(
      outcome as () => Promise<Awaited<ReturnType<typeof runBackup>>>,
    );

    expect(await runBackupHandler(`${origin}/${PING_KEY}`)).toBe(1);
    expect(requests).toEqual([]);
  });

  it('AC-972: that the service refuses leaves the backup a success', async () => {
    vi.mocked(runBackup).mockResolvedValue(succeeded);
    answers = [answer(404, 'not found')];

    expect(await runBackupHandler(`${origin}/${PING_KEY}`)).toBe(0);
    expect(log.at(-1)).toEqual(['error', expect.anything(), 'alarm-signal-failed']);
  });

  it('is not sent without the setting', async () => {
    vi.mocked(runBackup).mockResolvedValue(succeeded);

    expect(await runBackupHandler(undefined)).toBe(0);
    expect(requests).toEqual([]);
    expect(log.map(([level]) => level)).toEqual(['info']);
  });
});

describe('AC-231: the setting ALARM_PING_URL', () => {
  const check = envSchema.pick({ ALARM_PING_URL: true });

  it.each([
    ['the service', 'https://hc-ping.com/aZ3_secret-ping-key'],
    ['a self-hosted one', 'https://alarm.example.test:8443/ping/aZ3_secret-ping-key'],
  ])('takes the address of %s', (_, ALARM_PING_URL) => {
    expect(check.parse({ ALARM_PING_URL })).toEqual({ ALARM_PING_URL });
  });

  it('is unset when empty, as docker-compose.yml passes it on', () => {
    expect(check.parse({ ALARM_PING_URL: '' })).toEqual({ ALARM_PING_URL: undefined });
  });

  it.each([
    ['the key alone', PING_KEY],
    ['an address without a key', 'https://hc-ping.com'],
    ['an address without a key, with a slash', 'https://hc-ping.com/'],
    ['a slash at the end', `https://hc-ping.com/${PING_KEY}/`],
    ['an unencrypted address', `http://hc-ping.com/${PING_KEY}`],
    ['a space', ` https://hc-ping.com/${PING_KEY}`],
    ['the placeholder', 'https://hc-ping.com/<ping-key>'],
    ['parameters', `https://hc-ping.com/${PING_KEY}?create=1`],
    ['the address of a check', `https://hc-ping.com/${PING_KEY}/server`],
  ])('is refused, without repeating it, when it is %s', (_, ALARM_PING_URL) => {
    const { error } = check.safeParse({ ALARM_PING_URL });
    expect(error?.issues.map((issue) => issue.path)).toEqual([['ALARM_PING_URL']]);
    expect(error?.message).not.toContain(PING_KEY);
  });
});
