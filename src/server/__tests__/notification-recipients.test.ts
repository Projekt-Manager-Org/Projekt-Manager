/** Who an event is for and who is pushed (verification.md §15.24). */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';

import { eq } from 'drizzle-orm';

import {
  startApp,
  stopApp,
  login,
  authGet,
  authPost,
  authPatch,
  authDelete,
  createTestUserSession,
  deactivateUser,
  getDb,
} from '../../test/api-helpers.js';
import {
  clearRules,
  createProject,
  createRule,
  eventsOf,
  recordPushes,
  registerDevice,
  rule,
  seedUserIds,
  succeeded,
  type SeedUser,
  type SentPush,
} from '../../test/fixtures/notificationEvents.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { auditLog, pushSubscriptions, users } from '../db/schema.js';
import { publishSystemEvent, whenPushesSent } from '../services/notification-publisher.js';

let ownerToken: string;
let officeToken: string;
let ids: Record<SeedUser, string>;
let pushes: SentPush[];

beforeAll(async () => {
  await startApp();
  ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
  officeToken = await login(SEED_USERS.office.username, SEED_DEFAULT_PASSWORD);
  ids = await seedUserIds();
});

beforeEach(async () => {
  await clearRules();
  await getDb().delete(pushSubscriptions);
  pushes = recordPushes();
});

afterAll(stopApp);

const pushedDevices = () => pushes.map((push) => push.device.endpoint).sort();

/** Moves a project from Beauftragt to Geplant; returns the event. */
async function move(token: string, projectId?: string) {
  const id = projectId ?? (await createProject(ownerToken, 'beauftragt')).id;
  const events = await eventsOf(async () =>
    succeeded(
      await authPost(token, `/api/projects/${id}/transition/forward`, {
        expectedStatus: 'beauftragt',
      }),
    ),
  );
  expect(events).toHaveLength(1);
  return events[0]!;
}

describe('AC-192: the recipients of a move to Geplant', () => {
  const MOVE = 'project.transition_forward';

  beforeAll(async () => {
    await getDb()
      .update(users)
      .set({ roles: ['bookkeeper', 'worker'] })
      .where(eq(users.id, ids.bookkeeper));
  });

  it.each<{ named: string; rules: () => ReturnType<typeof rule>[]; expected: SeedUser[] }>([
    {
      named: 'the holders of each role',
      rules: () => [rule(MOVE, { roles: ['owner', 'office'] })],
      expected: ['owner', 'office'],
    },
    {
      named: 'the holders of a role, also as their second one, without the deactivated ones',
      rules: () => [rule(MOVE, { roles: ['worker'] })],
      expected: ['worker1', 'worker2', 'bookkeeper'],
    },
    {
      named: "this project's assigned workers without the deactivated ones",
      rules: () => [rule(MOVE, { includeAssignedWorkers: true })],
      expected: ['worker1'],
    },
    {
      named: 'single users',
      rules: () => [rule(MOVE, { userIds: [ids.worker2, ids.bookkeeper] })],
      expected: ['worker2', 'bookkeeper'],
    },
    {
      named: 'roles, assigned workers and single users of one rule together',
      rules: () => [
        rule(MOVE, { roles: ['office'], includeAssignedWorkers: true, userIds: [ids.owner] }),
      ],
      expected: ['office', 'worker1', 'owner'],
    },
    {
      named: 'the users of all its rules, each once',
      rules: () => [
        rule(MOVE, { roles: ['worker'], userIds: [ids.worker1] }),
        rule(MOVE, { roles: ['office'], userIds: [ids.worker1, ids.owner] }),
      ],
      expected: ['worker1', 'worker2', 'bookkeeper', 'office', 'owner'],
    },
    {
      named: 'the users of a rule for the new status, not of one for the old',
      rules: () => [
        rule(MOVE, { stateFilter: 'geplant', userIds: [ids.owner] }),
        rule(MOVE, { stateFilter: 'beauftragt', userIds: [ids.office] }),
      ],
      expected: ['owner'],
    },
    {
      named: 'nobody from a switched-off rule or a rule for another class',
      rules: () => [
        rule(MOVE, { enabled: false, userIds: [ids.owner] }),
        rule('project.transition_backward', { userIds: [ids.office] }),
      ],
      expected: [],
    },
  ])('$named', async ({ rules, expected }) => {
    const { userId: former } = await createTestUserSession({ roles: ['worker'] });
    const { id } = await createProject(ownerToken, 'beauftragt', [ids.worker1, former]);
    await deactivateUser(former);
    await createProject(ownerToken, 'beauftragt', [ids.worker2]);
    for (const body of rules()) await createRule(ownerToken, body);

    const { recipients } = await move(officeToken, id);

    expect(recipients.sort()).toEqual(expected.map((user) => ids[user]).sort());
  });
});

describe('AC-203: a rule names a user who has left', () => {
  it.each([
    ['deactivated', (id: string) => authPost(ownerToken, `/api/users/${id}/deactivate`, {})],
    ['deleted', (id: string) => authDelete(ownerToken, `/api/users/${id}`)],
  ])('%s: the other recipients are still pushed, the rule is unchanged', async (_, leave) => {
    const former = await createTestUserSession({ roles: ['worker'] });
    await registerDevice(former.token);
    const ownerDevice = await registerDevice(ownerToken);
    const body = rule('project.transition_forward', { userIds: [former.userId, ids.owner] });
    const ruleId = await createRule(ownerToken, body);
    succeeded(await leave(former.userId));

    const { recipients } = await move(officeToken);

    expect(recipients).toEqual([ids.owner]);
    expect(pushedDevices()).toEqual([ownerDevice]);
    const stored = await authGet(ownerToken, `/api/notification-rules/${ruleId}`);
    expect(stored.json()).toMatchObject(body);
  });
});

it('AC-195: a muted user stays a recipient and is pushed again once unmuted', async () => {
  await createRule(ownerToken, rule('project.transition_forward', { userIds: [ids.owner] }));
  const device = await registerDevice(ownerToken);

  succeeded(await authPatch(ownerToken, '/api/auth/me', { pushMuted: true }));
  expect((await move(officeToken)).recipients).toEqual([ids.owner]);
  expect(pushedDevices()).toEqual([]);

  succeeded(await authPatch(ownerToken, '/api/auth/me', { pushMuted: false }));
  await move(officeToken);
  expect(pushedDevices()).toEqual([device]);
});

it('AC-321: the user who made the change is a recipient but not pushed', async () => {
  await createRule(ownerToken, rule('project.transition_forward', { roles: ['owner', 'office'] }));
  await registerDevice(ownerToken);
  const officeDevice = await registerDevice(officeToken);

  const { recipients } = await move(ownerToken);

  expect(recipients.sort()).toEqual([ids.owner, ids.office].sort());
  expect(pushedDevices()).toEqual([officeDevice]);
});

it('AC-646: the pushes are sent within 5 seconds of the change', async () => {
  await createRule(ownerToken, rule('project.transition_forward', { userIds: [ids.owner] }));
  await registerDevice(ownerToken, 'phone');
  await registerDevice(ownerToken, 'laptop');
  const { id } = await createProject(ownerToken, 'beauftragt');

  const start = performance.now();
  await move(officeToken, id);

  expect(performance.now() - start).toBeLessThan(5000);
  expect(pushes).toHaveLength(2);
});

it.each(['backup.failed', 'disk.threshold_reached'] as const)(
  'AC-371: a %s event is pushed and records no audit entry',
  async (eventClass) => {
    await createRule(ownerToken, rule(eventClass, { userIds: [ids.owner] }));
    await registerDevice(ownerToken);
    const before = await getDb().$count(auditLog);

    await publishSystemEvent({ eventClass });
    await whenPushesSent();

    expect(pushes).toHaveLength(1);
    expect(await getDb().$count(auditLog)).toBe(before);
  },
);
