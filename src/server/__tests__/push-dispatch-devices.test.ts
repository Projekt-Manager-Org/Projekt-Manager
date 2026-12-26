/**
 * Pushes to a recipient's devices — AC-645, AC-647, AC-675 (§15.24) — and
 * what happens to a push that fails (ARCHITECTURE.md, Errors).
 *
 * A `backup.failed` event has no actor (AC-321), so its recipients, owner
 * and office, are always pushed.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';

import {
  startApp,
  stopApp,
  login,
  authPost,
  authDelete,
  getApp,
  getDb,
} from '../../test/api-helpers.js';
import {
  clearRules,
  createProject,
  createRule,
  recordPushes,
  registerDevice,
  rule,
  succeeded,
  type SentPush,
} from '../../test/fixtures/notificationEvents.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { pushSubscriptions } from '../db/schema.js';
import { publishSystemEvent, whenPushesSent } from '../services/notification-publisher.js';
import type { PushSendResult } from '../services/PushDispatcher.js';

const PINO_ERROR = 50;

let ownerToken: string;
let officeToken: string;
const logLines: string[] = [];

let pushes: SentPush[];
/** Answers of the push service, in the order of the pushes; `ok` once used up. */
let answers: (() => Promise<PushSendResult>)[];

const refused = async (): Promise<PushSendResult> => ({ status: 'error', error: 'push refused' });
const expired = async (): Promise<PushSendResult> => ({ status: 'gone' });
const unreachable = () => Promise.reject(new Error('push service unreachable'));

beforeAll(async () => {
  await startApp({ logStream: { write: (line) => void logLines.push(line) } });
  ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
  officeToken = await login(SEED_USERS.office.username, SEED_DEFAULT_PASSWORD);
  await clearRules();
  await createRule(ownerToken, rule('backup.failed', { roles: ['owner', 'office'] }));
});

beforeEach(async () => {
  answers = [];
  pushes = recordPushes(() => answers.shift()?.() ?? Promise.resolve({ status: 'ok' }));
  await getDb().delete(pushSubscriptions);
});

afterAll(stopApp);

const pushedDevices = () => pushes.map((push) => push.device.endpoint).sort();

async function pushBackupWarning(): Promise<void> {
  logLines.length = 0;
  await publishSystemEvent({ eventClass: 'backup.failed', payload: { reason: 'backup-stale' } });
  await whenPushesSent();
}

describe('AC-645: an event is pushed to every device its recipients registered', () => {
  it("pushes each of every recipient's devices once, with the keys it registered", async () => {
    const devices = [
      await registerDevice(ownerToken, 'phone'),
      await registerDevice(ownerToken, 'laptop'),
      await registerDevice(officeToken, 'office-pc'),
    ];

    await pushBackupWarning();

    expect(pushedDevices()).toEqual(devices.sort());
    for (const { device } of pushes) {
      const name = device.endpoint.split('/').at(-1);
      expect(device).toMatchObject({ p256dh: `p256dh-${name}`, auth: `auth-${name}` });
    }
  });

  it('uses the new keys of a device that registered again', async () => {
    const endpoint = await registerDevice(ownerToken);
    const keys = { p256dh: 'new-p256dh', auth: 'new-auth' };
    succeeded(await authPost(ownerToken, '/api/push-subscriptions', { endpoint, keys }));

    await pushBackupWarning();

    expect(pushes.map(({ device }) => device)).toEqual([
      expect.objectContaining({ endpoint, ...keys }),
    ]);
  });
});

it.each([
  ['cannot be reached', unreachable],
  ['is refused', refused],
  ['has expired', expired],
])('AC-647: a device that %s does not stop the pushes to the others', async (_, answer) => {
  const devices = [
    await registerDevice(ownerToken),
    await registerDevice(ownerToken),
    await registerDevice(ownerToken),
  ];
  answers = [answer];

  await pushBackupWarning();

  expect(pushedDevices()).toEqual(devices.sort());
});

it('AC-675: an unregistered device is no longer pushed, the others are', async () => {
  const removed = await registerDevice(ownerToken, 'old-phone');
  const kept = [
    await registerDevice(ownerToken, 'tablet'),
    await registerDevice(ownerToken, 'laptop'),
  ];
  const url = `/api/push-subscriptions?endpoint=${encodeURIComponent(removed)}`;
  succeeded(await authDelete(ownerToken, url));

  await pushBackupWarning();

  expect(pushedDevices()).toEqual(kept.sort());
});

describe('a push that fails (ARCHITECTURE.md, Errors)', () => {
  it('logs the event class and the reason, not the device address, its keys or the push text', async () => {
    await registerDevice(ownerToken);
    answers = [refused];

    await pushBackupWarning();

    expect(logLines).toHaveLength(1);
    expect(JSON.parse(logLines[0]!)).toMatchObject({
      level: PINO_ERROR,
      event: 'push-failed',
      eventClass: 'backup.failed',
      error: 'push refused',
    });
    const { device, payload } = pushes[0]!;
    for (const secret of [
      device.endpoint,
      device.p256dh,
      device.auth,
      payload.title,
      payload.body,
    ]) {
      expect(logLines[0]).not.toContain(secret);
    }
  });

  it('AC-645: removes an expired device without logging it, and keeps the others', async () => {
    for (let i = 0; i < 3; i += 1) await registerDevice(ownerToken);
    answers = [expired, refused];

    await pushBackupWarning();

    const left = await getDb().select().from(pushSubscriptions);
    expect(left.map((row) => row.endpoint).sort()).toEqual(
      pushes
        .slice(1)
        .map((push) => push.device.endpoint)
        .sort(),
    );
    expect(logLines).toHaveLength(1); // the refused push
  });
});

// Last: it closes the app.
it('#1472: a push service that does not answer holds up neither the change nor the other devices, and a shutdown waits for it', async () => {
  const devices = [await registerDevice(ownerToken), await registerDevice(ownerToken)];
  await createRule(ownerToken, rule('project.transition_forward', { roles: ['owner'] }));
  const { id } = await createProject(ownerToken, 'beauftragt');
  let answer!: () => void;
  const silent = new Promise<PushSendResult>((resolve) => {
    answer = () => resolve({ status: 'ok' });
  });
  answers = [() => silent];

  succeeded(
    await authPost(officeToken, `/api/projects/${id}/transition/forward`, {
      expectedStatus: 'beauftragt',
    }),
  );
  expect(pushedDevices()).toEqual(devices.sort());

  let closed = false;
  const closing = getApp()
    .close()
    .then(() => (closed = true));
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(closed).toBe(false);
  answer();
  await closing;
});
