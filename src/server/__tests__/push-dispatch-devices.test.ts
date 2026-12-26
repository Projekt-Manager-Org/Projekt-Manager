/**
 * Push dispatch across a recipient's devices — AC-645, AC-647 and AC-675 in
 * §15.24 — and the log line of a failed push (ARCHITECTURE.md, Errors).
 *
 * A recording transport replaces the no-op one for this file, so the test
 * sees each device the publisher pushes to. A `backup.failed` system event
 * has no actor (AC-321), so the rule's recipients (owner, office) are
 * always pushed.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { sql } from 'drizzle-orm';

import {
  startApp,
  stopApp,
  login,
  authGet,
  authPost,
  authDelete,
  getApp,
} from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { createDatabase } from '../db/connection.js';
import {
  publishSystemEvent,
  registerNotificationPublisher,
  whenPushesSent,
} from '../services/notification-publisher.js';
import { composePushPayload } from '../services/pushPayloadComposer.js';
import type { PushDispatcher } from '../services/PushDispatcher.js';

const PINO_ERROR = 50;

const conn = createDatabase();
let ownerToken: string;
let officeToken: string;
let ownerId: string;
let officeId: string;

/** Endpoints the transport was asked to push to, in order. */
const attempted: string[] = [];
/** When set, decides the outcome for each push; otherwise every push succeeds. */
let outcome: ((callIndex: number) => 'ok' | 'gone' | 'error' | 'throw') | null = null;
/** When set, no push is answered before it settles. */
let answered: Promise<void> | null = null;
const logLines: string[] = [];

const recordingDispatcher: PushDispatcher = {
  async send(target) {
    attempted.push(target.endpoint);
    const result = outcome?.(attempted.length - 1) ?? 'ok';
    await answered;
    if (result === 'throw') throw new Error('push service unreachable');
    return result === 'error' ? { status: result, error: 'push refused' } : { status: result };
  },
};

beforeAll(async () => {
  await startApp({ logStream: { write: (line) => void logLines.push(line) } });
  registerNotificationPublisher({ db: conn.db, dispatcher: recordingDispatcher });
  ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
  officeToken = await login(SEED_USERS.office.username, SEED_DEFAULT_PASSWORD);
  const rows = await conn.db.execute(
    sql`SELECT id, username FROM users
        WHERE username IN (${SEED_USERS.owner.username}, ${SEED_USERS.office.username})`,
  );
  const idOf = new Map(
    (rows.rows as { id: string; username: string }[]).map((r) => [r.username, r.id]),
  );
  ownerId = idOf.get(SEED_USERS.owner.username)!;
  officeId = idOf.get(SEED_USERS.office.username)!;

  const rule = await authPost(ownerToken, '/api/notification-rules', {
    eventClass: 'backup.failed',
    recipientSpec: { roles: [], includeAssignedWorkers: false, userIds: [ownerId, officeId] },
    enabled: true,
  });
  expect(rule.statusCode).toBe(201);
});

beforeEach(async () => {
  attempted.length = 0;
  outcome = null;
  answered = null;
  logLines.length = 0;
  await conn.db.execute(sql`DELETE FROM push_subscriptions`);
});

afterAll(async () => {
  await stopApp();
  await conn.pool.end();
});

async function registerDevices(token: string, ...labels: string[]): Promise<string[]> {
  const endpoints: string[] = [];
  for (const label of labels) {
    const endpoint = `https://push.test.example/devices-${label}-${Date.now().toString(36)}`;
    const res = await authPost(token, '/api/push-subscriptions', {
      endpoint,
      keys: { p256dh: 'device-p256dh-key', auth: 'device-auth-key' },
    });
    expect(res.statusCode).toBeLessThan(300);
    endpoints.push(endpoint);
  }
  return endpoints.sort();
}

describe('AC-645: an event is pushed to every device its recipients registered', () => {
  it("pushes each of every recipient's devices once", async () => {
    const ownerDevices = await registerDevices(ownerToken, 'phone', 'laptop');
    const officeDevices = await registerDevices(officeToken, 'office-pc');
    const devices = [...ownerDevices, ...officeDevices].sort();

    await publishSystemEvent({ eventClass: 'backup.failed', payload: { reason: 'backup-stale' } });

    expect([...attempted].sort()).toEqual(devices);
  });
});

describe('AC-647: a failing device does not stop pushes to the others', () => {
  it('still pushes the other devices when the first push throws', async () => {
    const devices = await registerDevices(ownerToken, 'a', 'b');
    outcome = (i) => (i === 0 ? 'throw' : 'ok');

    await publishSystemEvent({ eventClass: 'backup.failed', payload: { reason: 'backup-stale' } });

    expect([...attempted].sort()).toEqual(devices);
  });

  it('still pushes the other devices when the first push reports an error', async () => {
    const devices = await registerDevices(ownerToken, 'c', 'd');
    outcome = (i) => (i === 0 ? 'error' : 'ok');

    await publishSystemEvent({ eventClass: 'backup.failed', payload: { reason: 'backup-stale' } });

    expect([...attempted].sort()).toEqual(devices);
  });
});

describe('a failed push is logged (ARCHITECTURE.md, Errors)', () => {
  it('names the event class and the reason, not the device address, its keys or the push text', async () => {
    const [endpoint] = await registerDevices(ownerToken, 'unreachable');
    outcome = () => 'error';
    logLines.length = 0;

    await publishSystemEvent({ eventClass: 'backup.failed', payload: { reason: 'backup-stale' } });
    await whenPushesSent();

    expect(logLines).toHaveLength(1);
    expect(JSON.parse(logLines[0]!)).toMatchObject({
      level: PINO_ERROR,
      event: 'push-failed',
      eventClass: 'backup.failed',
      error: 'push refused',
    });
    const { title, body } = composePushPayload('backup.failed', null, { reason: 'backup-stale' });
    for (const secret of [endpoint!, 'device-p256dh-key', 'device-auth-key', title, body]) {
      expect(logLines[0]).not.toContain(secret);
    }
  });
});

describe('an expired device is removed, not logged (ARCHITECTURE.md, Errors)', () => {
  it('keeps the devices whose push succeeded or failed for now', async () => {
    await registerDevices(ownerToken, 'expired', 'busy', 'phone');
    const answers = ['gone', 'error', 'ok'] as const;
    outcome = (i) => answers[i]!;
    logLines.length = 0;

    await publishSystemEvent({ eventClass: 'backup.failed', payload: { reason: 'backup-stale' } });
    await whenPushesSent();

    const { rows } = await conn.db.execute(sql`SELECT endpoint FROM push_subscriptions`);
    expect(rows.map((r) => r.endpoint).sort()).toEqual(attempted.slice(1).sort());
    expect(logLines).toHaveLength(1); // the 'error' push
  });
});

describe('AC-675: unregistering a device stops pushes to it, not to the others', () => {
  it("pushes only the user's remaining device", async () => {
    const [removed, kept] = await registerDevices(ownerToken, 'old-phone', 'tablet');
    const res = await authDelete(
      ownerToken,
      `/api/push-subscriptions?endpoint=${encodeURIComponent(removed!)}`,
    );
    expect(res.statusCode).toBeLessThan(300);

    await publishSystemEvent({ eventClass: 'backup.failed', payload: { reason: 'backup-stale' } });

    expect(attempted).toEqual([kept]);
  });
});

// Last: it closes the app.
describe('#1472: a push service that does not answer', () => {
  it('holds up neither the change nor the other devices, and a shutdown waits for it', async () => {
    const devices = await registerDevices(ownerToken, 'silent', 'phone');
    const rule = await authPost(ownerToken, '/api/notification-rules', {
      eventClass: 'project.transition_forward',
      recipientSpec: { roles: [], includeAssignedWorkers: false, userIds: [ownerId] },
      enabled: true,
    });
    expect(rule.statusCode).toBe(201);
    const { data: projects } = (await authGet(officeToken, '/api/projects?limit=200')).json() as {
      data: { id: string; status: string }[];
    };
    const { id } = projects.find((p) => p.status === 'beauftragt')!;
    let answer!: () => void;
    answered = new Promise((resolve) => (answer = resolve));

    const moved = await authPost(officeToken, `/api/projects/${id}/transition/forward`, {
      expectedStatus: 'beauftragt',
    });

    expect(moved.statusCode).toBe(200);
    expect([...attempted].sort()).toEqual(devices);

    let closed = false;
    const closing = getApp()
      .close()
      .then(() => (closed = true));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(closed).toBe(false);
    answer();
    await closing;
  });
});
