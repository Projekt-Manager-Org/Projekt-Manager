/** Which projects are unread for whom (verification.md §15.24, unread marks). */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import {
  startApp,
  stopApp,
  login,
  authDelete,
  authGet,
  authPatch,
  authPost,
  getDb,
} from '../../test/api-helpers.js';
import {
  clearRules,
  createProject,
  createRule,
  recordPushes,
  rule,
  seedUserIds,
  succeeded,
  type SeedUser,
} from '../../test/fixtures/notificationEvents.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { projectUnread } from '../db/schema.js';

const READERS = ['owner', 'office', 'worker1', 'worker2'] as const;
type Reader = (typeof READERS)[number];

let tokens: Record<Reader, string>;
let ids: Record<SeedUser, string>;

beforeAll(async () => {
  await startApp();
  const signedIn = await Promise.all(
    READERS.map(async (user) => [
      user,
      await login(SEED_USERS[user].username, SEED_DEFAULT_PASSWORD),
    ]),
  );
  tokens = Object.fromEntries(signedIn) as Record<Reader, string>;
  ids = await seedUserIds();
});

beforeEach(async () => {
  await clearRules();
  await getDb().delete(projectUnread);
  recordPushes();
});

afterAll(stopApp);

const unreadOf = async (user: Reader): Promise<string[]> =>
  (
    succeeded(await authGet(tokens[user], '/api/projects/unread')).json() as {
      projectIds: string[];
    }
  ).projectIds;

/** The users for whom the project is unread. */
async function markedFor(projectId: string): Promise<Reader[]> {
  const marked: Reader[] = [];
  for (const user of READERS) if ((await unreadOf(user)).includes(projectId)) marked.push(user);
  return marked;
}

const send = async (from: Reader, projectId: string) =>
  succeeded(await authPost(tokens[from], `/api/projects/${projectId}/messages`, { text: 'Neu' }));

const view = (user: Reader, projectId: string) =>
  authDelete(tokens[user], `/api/projects/${projectId}/unread`);

const messageRule = (recipients: Parameters<typeof rule>[1]) =>
  createRule(tokens.owner, rule('project.message_added', recipients));

describe('AC-927: an event marks its project unread for its recipients', () => {
  it('marks it for every recipient but the one who caused it, and marks no other project', async () => {
    const { id } = await createProject(tokens.owner, 'geplant', [ids.worker1, ids.worker2]);
    const { id: other } = await createProject(tokens.owner, 'geplant', [ids.worker1]);
    await messageRule({ roles: ['office'], includeAssignedWorkers: true });

    await send('worker1', id);

    expect(await markedFor(id)).toEqual(['office', 'worker2']);
    expect(await markedFor(other)).toEqual([]);
  });

  it('marks it for a user with push muted', async () => {
    const { id } = await createProject(tokens.owner, 'geplant');
    await messageRule({ userIds: [ids.office] });
    succeeded(await authPatch(tokens.office, '/api/auth/me', { pushMuted: true }));
    try {
      await send('owner', id);
      expect(await markedFor(id)).toEqual(['office']);
    } finally {
      succeeded(await authPatch(tokens.office, '/api/auth/me', { pushMuted: false }));
    }
  });

  // Each class finds its project in another place of the change.
  it.each<{
    named: string;
    body: Parameters<typeof rule>;
    change: (id: string) => Promise<unknown>;
  }>([
    {
      named: 'a status move',
      body: ['project.transition_forward', { roles: ['office'] }],
      change: (id) =>
        authPost(tokens.owner, `/api/projects/${id}/transition/forward`, {
          expectedStatus: 'beauftragt',
        }),
    },
    {
      named: 'changed assigned workers',
      body: ['project.assignment_changed', { roles: ['office'] }],
      change: (id) =>
        authPatch(tokens.owner, `/api/projects/${id}`, { assignedWorkerIds: [ids.worker1] }),
    },
  ])('marks it after $named', async ({ body, change }) => {
    const { id } = await createProject(tokens.owner, 'beauftragt');
    await createRule(tokens.owner, rule(...body));

    succeeded((await change(id)) as Parameters<typeof succeeded>[0]);

    expect(await markedFor(id)).toEqual(['office']);
  });

  it('marks it again for one who viewed it while another still has it unread', async () => {
    const { id } = await createProject(tokens.owner, 'geplant', [ids.worker1]);
    await messageRule({ userIds: [ids.office, ids.worker1] });
    await send('owner', id);
    succeeded(await view('worker1', id));

    await send('owner', id);

    expect(await markedFor(id)).toEqual(['office', 'worker1']);
  });
});

it('AC-929: viewing ends only the mark on that project, and the next event marks it again', async () => {
  const [{ id }, { id: other }] = [
    await createProject(tokens.owner, 'geplant'),
    await createProject(tokens.owner, 'geplant'),
  ];
  await messageRule({ userIds: [ids.office] });
  await send('owner', id);
  await send('owner', other);

  succeeded(await view('office', id));
  expect(await unreadOf('office')).toEqual([other]);

  await send('owner', id);
  expect((await unreadOf('office')).sort()).toEqual([id, other].sort());
});

it("AC-931: a view leaves the other users' marks", async () => {
  const { id } = await createProject(tokens.owner, 'geplant', [ids.worker1]);
  await messageRule({ roles: ['owner', 'office'], includeAssignedWorkers: true });
  await send('office', id);
  expect(await markedFor(id)).toEqual(['owner', 'worker1']);

  succeeded(await view('worker1', id));

  expect(await markedFor(id)).toEqual(['owner']);
});
