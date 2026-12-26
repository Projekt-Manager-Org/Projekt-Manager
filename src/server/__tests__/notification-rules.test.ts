/** Notification rules over the API: what a save stores, refuses and records (§15.24). */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';

import {
  startApp,
  stopApp,
  login,
  authGet,
  authPost,
  authPatch,
  authDelete,
  createTestUserSession,
  getDb,
} from '../../test/api-helpers.js';
import {
  clearRules,
  createProject,
  createRule,
  eventsOf,
  rule,
  seedUserIds,
  succeeded,
  type SeedUser,
} from '../../test/fixtures/notificationEvents.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import type { NotificationRule, NotificationRuleInput } from '../../domain/notifications.js';
import { auditLog } from '../db/schema.js';

const RULES = '/api/notification-rules';

let ownerToken: string;
let ids: Record<SeedUser, string>;

beforeAll(async () => {
  await startApp();
  ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
  ids = await seedUserIds();
});

beforeEach(clearRules);

afterAll(stopApp);

/** Every stored rule, by id. */
async function storedRules(): Promise<Record<string, NotificationRuleInput>> {
  const { data } = succeeded(await authGet(ownerToken, RULES)).json() as {
    data: NotificationRule[];
  };
  return Object.fromEntries(
    data.map(({ id, eventClass, stateFilter, recipientSpec, enabled }) => [
      id,
      { eventClass, stateFilter, recipientSpec, enabled },
    ]),
  );
}

describe('AC-860: a rule is stored as the form sends it', () => {
  const everyRecipient = () => ({
    roles: ['office', 'bookkeeper'],
    includeAssignedWorkers: true,
    userIds: [ids.owner, ids.worker2],
  });

  it.each<[string, () => NotificationRuleInput]>([
    [
      'a forward move',
      () => rule('project.transition_forward', { stateFilter: 'geplant', ...everyRecipient() }),
    ],
    [
      'a backward move, switched off',
      () =>
        rule('project.transition_backward', {
          stateFilter: 'angebot',
          ...everyRecipient(),
          enabled: false,
        }),
    ],
    ['archiving', () => rule('project.archived', everyRecipient())],
    ['an assignment', () => rule('project.assignment_changed', everyRecipient())],
    ['an upload', () => rule('project.attachment_added', everyRecipient())],
    ['a backup warning', () => rule('backup.failed', { roles: ['owner'], userIds: [ids.office] })],
    ['a storage warning', () => rule('disk.threshold_reached', { roles: ['owner', 'office'] })],
  ])('a new rule for %s', async (_, body) => {
    const id = await createRule(ownerToken, body());

    expect(await storedRules()).toEqual({ [id]: body() });
  });

  it.each<[string, () => NotificationRuleInput]>([
    ['the event class', () => rule('project.archived', { roles: ['owner'] })],
    [
      'the Ziel-Status',
      () => rule('project.transition_forward', { stateFilter: 'in_arbeit', roles: ['owner'] }),
    ],
    [
      'the recipients',
      () =>
        rule('project.transition_forward', {
          stateFilter: 'geplant',
          roles: ['office'],
          includeAssignedWorkers: true,
          userIds: [ids.worker1],
        }),
    ],
    [
      'Aktiv',
      () =>
        rule('project.transition_forward', {
          stateFilter: 'geplant',
          roles: ['owner'],
          enabled: false,
        }),
    ],
  ])('an edit of %s, and only in the edited rule', async (_, body) => {
    const stored = rule('project.transition_forward', { stateFilter: 'geplant', roles: ['owner'] });
    const [edited, other] = [
      await createRule(ownerToken, stored),
      await createRule(ownerToken, stored),
    ];

    const res = succeeded(await authPatch(ownerToken, `${RULES}/${edited}`, { ...body() }));

    expect(res.json()).toMatchObject(body());
    expect(await storedRules()).toEqual({ [edited]: body(), [other]: stored });
  });
});

describe('AC-190: a rule that breaks a constraint is refused and nothing changes', () => {
  const UNKNOWN_USER = '00000000-0000-0000-0000-0000000fffff';

  const broken: [string, () => Record<string, unknown>][] = [
    [
      'an unknown event class',
      () => ({ ...rule('backup.failed', { roles: ['owner'] }), eventClass: 'project.unknown' }),
    ],
    [
      'a Ziel-Status on a class without one',
      () => ({ ...rule('project.archived', { stateFilter: 'geplant', roles: ['owner'] }) }),
    ],
    [
      'an unknown Ziel-Status',
      () => ({
        ...rule('project.transition_forward', { stateFilter: 'unknown', roles: ['owner'] }),
      }),
    ],
    [
      'assigned workers of a backup warning',
      () => ({ ...rule('backup.failed', { roles: ['owner'], includeAssignedWorkers: true }) }),
    ],
    [
      'assigned workers of a storage warning',
      () => ({
        ...rule('disk.threshold_reached', { roles: ['owner'], includeAssignedWorkers: true }),
      }),
    ],
    [
      'an unknown role among known ones',
      () => ({ ...rule('project.archived', { roles: ['owner', 'ceo'] }) }),
    ],
    [
      'an unknown user',
      () => ({
        ...rule('project.archived', { roles: ['owner'], userIds: [ids.office, UNKNOWN_USER] }),
      }),
    ],
    [
      'a deactivated user',
      () => ({ ...rule('project.archived', { roles: ['owner'], userIds: [ids.inactive] }) }),
    ],
    ['no recipient', () => ({ ...rule('project.archived', {}) })],
  ];

  it.each(broken)('a new rule with %s', async (_, body) => {
    const res = await authPost(ownerToken, RULES, body());

    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe('VALIDATION_ERROR');
    expect(await storedRules()).toEqual({});
  });

  it.each([
    ...broken,
    [
      'a class that does not admit the stored Ziel-Status',
      () => ({ eventClass: 'project.archived' }),
    ] as (typeof broken)[number],
  ])('an edit to %s', async (_, body) => {
    const stored = rule('project.transition_forward', {
      stateFilter: 'geplant',
      roles: ['owner'],
      userIds: [ids.office],
    });
    const id = await createRule(ownerToken, stored);

    const res = await authPatch(ownerToken, `${RULES}/${id}`, body());

    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe('VALIDATION_ERROR');
    expect(await storedRules()).toEqual({ [id]: stored });
  });
});

it.each([
  ['deactivated', (id: string) => authPost(ownerToken, `/api/users/${id}/deactivate`, {})],
  ['deleted', (id: string) => authDelete(ownerToken, `/api/users/${id}`)],
])('#1473: a rule naming a since %s user can still be edited', async (_, leave) => {
  const { userId } = await createTestUserSession({ roles: ['worker'] });
  const named = { roles: ['owner'], userIds: [userId] };
  const id = await createRule(ownerToken, rule('project.archived', named));
  succeeded(await leave(userId));

  const switchedOff = rule('project.archived', { ...named, enabled: false });
  succeeded(await authPatch(ownerToken, `${RULES}/${id}`, { ...switchedOff }));

  expect(await storedRules()).toEqual({ [id]: switchedOff });
});

it('AC-644: each rule change applies to the events fired after it, and to its rule only', async () => {
  const recipients = async () => {
    const { id } = await createProject(ownerToken, 'beauftragt');
    const [event] = await eventsOf(async () =>
      succeeded(
        await authPost(ownerToken, `/api/projects/${id}/transition/forward`, {
          expectedStatus: 'beauftragt',
        }),
      ),
    );
    return event!.recipients.sort();
  };
  const edit = async (id: string, change: Partial<NotificationRuleInput>) =>
    succeeded(await authPatch(ownerToken, `${RULES}/${id}`, change));
  const notifying = (...userIds: string[]) => rule('project.transition_forward', { userIds });

  expect(await recipients()).toEqual([]);

  const first = await createRule(ownerToken, notifying(ids.owner));
  const second = await createRule(ownerToken, notifying(ids.office));
  expect(await recipients()).toEqual([ids.owner, ids.office].sort());

  await edit(first, { enabled: false });
  expect(await recipients()).toEqual([ids.office]);

  await edit(first, { ...notifying(ids.worker1), enabled: true });
  expect(await recipients()).toEqual([ids.worker1, ids.office].sort());

  succeeded(await authDelete(ownerToken, `${RULES}/${second}`));
  expect(await recipients()).toEqual([ids.worker1]);
});

it('AC-393: creating, changing and deleting a rule record no audit entry', async () => {
  const before = await getDb().$count(auditLog);

  const id = await createRule(ownerToken, rule('project.archived', { roles: ['owner'] }));
  succeeded(await authPatch(ownerToken, `${RULES}/${id}`, { enabled: false }));
  succeeded(await authDelete(ownerToken, `${RULES}/${id}`));

  expect(await getDb().$count(auditLog)).toBe(before);
});
