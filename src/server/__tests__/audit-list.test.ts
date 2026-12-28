/**
 * Which audit entries a caller gets, in which order (verification.md §15.23,
 * §15.24). The changes are made once; the tests only read.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  authDelete,
  authGet,
  authPatch,
  authPost,
  createTestUserSession,
  getDb,
  login,
  startApp,
  stopApp,
} from '../../test/api-helpers.js';
import { uploadAttachment } from '../../test/fixtures/attachmentUpload.js';
import { binaryInitBody } from '../../test/fixtures/attachmentInit.js';
import {
  clearRules,
  createProject,
  createRule,
  rule,
  seedUserIds,
  succeeded,
  type SeedUser,
} from '../../test/fixtures/notificationEvents.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import type { AuditEntry } from '../../domain/audit.js';
import { auditLog, projectWorkers } from '../db/schema.js';

type Row = typeof auditLog.$inferSelect;
type Project = { id: string; label: string };

let owner: string;
let office: string;
let ids: Record<SeedUser, string>;
/** Holds two roles: may read the entries and can be assigned to projects. */
let reader: { userId: string; token: string };
/** The reader is assigned to `mine`; worker1 to `other`. */
let mine: Project;
let other: Project;
let midway: Date;
let everyEntry: Row[];

beforeAll(async () => {
  await startApp();
  owner = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
  office = await login(SEED_USERS.office.username, SEED_DEFAULT_PASSWORD);
  ids = await seedUserIds();
  reader = await createTestUserSession({ roles: ['office', 'worker'] });

  mine = await projectWithEveryEvent(reader.userId);
  await sleep(5);
  midway = new Date();
  await sleep(5);
  other = await projectWithEveryEvent(ids.worker1);
  await changeOneOfEachKind();

  everyEntry = await getDb().select().from(auditLog);
});

afterAll(stopApp);

async function projectWithEveryEvent(assigned: string): Promise<Project> {
  const project = await createProject(owner, 'beauftragt', [assigned]);
  const url = `/api/projects/${project.id}`;
  const move = async (direction: string, expectedStatus: string) =>
    succeeded(await authPost(owner, `${url}/transition/${direction}`, { expectedStatus }));
  await move('forward', 'beauftragt');
  await move('backward', 'geplant');
  const assign = async (assignedWorkerIds: string[]) =>
    succeeded(await authPatch(office, url, { assignedWorkerIds }));
  await assign([assigned, ids.worker2]);
  await assign([assigned]);
  await uploadAttachment(owner, project.id, binaryInitBody());
  succeeded(await authPost(owner, `${url}/messages`, { text: 'Gerüst steht.' }));
  succeeded(await authPatch(owner, url, { notes: 'Leiter' }));
  succeeded(await authDelete(owner, url));
  return project;
}

/** A project purge, a user deletion and a role change; and their harmless likes. */
async function changeOneOfEachKind(): Promise<void> {
  const { id } = await createProject(owner, 'anfrage');
  succeeded(await authDelete(owner, `/api/projects/${id}`));
  succeeded(await authDelete(owner, `/api/projects/${id}/purge`));
  const user = await createTestUserSession({ roles: ['worker'] });
  const url = `/api/users/${user.userId}`;
  succeeded(await authPatch(owner, url, { displayName: 'Lena Lack' }));
  succeeded(await authPatch(owner, url, { roles: ['office'] }));
  succeeded(await authDelete(owner, url));
  const customer = succeeded(await authPost(owner, '/api/customers', { name: '100% Huber_Bau' }));
  succeeded(await authDelete(owner, `/api/customers/${(customer.json() as Project).id}`));
}

async function list(token: string, query = ''): Promise<{ data: AuditEntry[]; total: number }> {
  return succeeded(await authGet(token, `/api/audit?limit=1000&${query}`)).json();
}

const idsOf = (rows: { id: string }[]) => rows.map((row) => row.id).sort();

describe('AC-625, AC-182: who gets which entries', () => {
  const ownersOnly = (row: Row) =>
    (row.entityType === 'project' && row.action === 'purge') ||
    (row.entityType === 'user' &&
      (row.action === 'delete' || 'roles' in (row.payload as { after: object }).after));

  it('the owner gets every entry', async () => {
    const { data, total } = await list(owner);
    expect(idsOf(data)).toEqual(idsOf(everyEntry));
    expect(total).toBe(everyEntry.length);
  });

  it('office gets every entry but purges, user deletions and role changes', async () => {
    const hidden = everyEntry.filter(ownersOnly);
    expect(hidden.map((row) => `${row.entityType} ${row.action}`).sort()).toEqual([
      'project purge',
      'user delete',
      'user update',
    ]);
    const { data, total } = await list(office);
    expect(idsOf([...data, ...hidden])).toEqual(idsOf(everyEntry));
    expect(total).toBe(data.length);

    for (const { id } of hidden) {
      expect((await authGet(owner, `/api/audit/${id}`)).statusCode).toBe(200);
      expect((await authGet(office, `/api/audit/${id}`)).statusCode).toBe(403);
    }
  });

  it('a worker gets none', async () => {
    const worker = await login(SEED_USERS.worker1.username, SEED_DEFAULT_PASSWORD);
    expect((await authGet(worker, '/api/audit')).statusCode).toBe(403);
    expect((await authGet(worker, `/api/audit/${everyEntry[0]!.id}`)).statusCode).toBe(403);
  });
});

it('AC-631: the feed of a project holds its own entries only', async () => {
  const { data } = await list(owner, `ancestorType=project&ancestorId=${mine.id}`);
  expect(idsOf(data)).toEqual(idsOf(everyEntry.filter((row) => row.ancestorEntityId === mine.id)));
  expect(new Set(data.map((entry) => entry.ancestorEntityLabel))).toEqual(new Set([mine.label]));
});

it('AC-626: the entries come newest first, also page by page', async () => {
  const { data, total } = await list(owner);
  const times = data.map((entry) => Date.parse(entry.createdAt));
  expect(times).toEqual([...times].sort((a, b) => b - a));
  expect(times.at(0)).toBeGreaterThan(times.at(-1)!);

  const paged: string[] = [];
  for (let offset = 0; offset < total; offset += 7) {
    const page = succeeded(await authGet(owner, `/api/audit?limit=7&offset=${offset}`)).json();
    expect(page.total).toBe(total);
    paged.push(...(page.data as AuditEntry[]).map((entry) => entry.id));
  }
  expect(paged).toEqual(data.map((entry) => entry.id));
});

describe('AC-629: only the entries matching every filter', () => {
  const named = (part: string) => (row: Row) => row.entityLabel?.includes(part) ?? false;

  it.each<[string, () => string, (row: Row) => boolean]>([
    ['kind of entity', () => 'entityType=attachment', (row) => row.entityType === 'attachment'],
    ['name, in any case', () => 'entityLabelQuery=dACH', named('Dach')],
    ['name with a % in it', () => 'entityLabelQuery=0%25%20', named('0% ')],
    ['name with a _ in it', () => 'entityLabelQuery=er_', named('er_')],
    ['actor', () => `actorId=${ids.office}`, (row) => row.actorId === ids.office],
    ['from', () => `from=${midway.toISOString()}`, (row) => row.createdAt > midway],
    ['to', () => `to=${midway.toISOString()}`, (row) => row.createdAt < midway],
    ['action', () => 'action=create', (row) => row.action === 'create'],
    [
      'all of them together',
      () =>
        `entityType=project_worker&entityLabelQuery=${SEED_USERS.worker2.displayName}` +
        `&actorId=${ids.office}&action=create&from=${midway.toISOString()}` +
        `&to=${new Date().toISOString()}`,
      (row) =>
        row.entityType === 'project_worker' &&
        row.entityId === other.id &&
        row.actorId === ids.office &&
        row.action === 'create',
    ],
  ])('%s', async (_filter, query, matches) => {
    const expected = everyEntry.filter(matches);
    expect(expected.length).toBeGreaterThan(0);
    expect(expected.length).toBeLessThan(everyEntry.length);

    const { data, total } = await list(owner, query());

    expect(idsOf(data)).toEqual(idsOf(expected));
    expect(total).toBe(expected.length);
  });

  it.each(['entityLabelQuery=ab', 'recipientScope=yes'])('%s is refused', async (query) => {
    expect((await authGet(owner, `/api/audit?${query}`)).statusCode).toBe(422);
  });
});

describe('AC-660: only the entries whose events are for the caller under the rules as they are now', () => {
  beforeEach(clearRules);

  const FORWARD = 'project.transition_forward';
  const EVENTS = {
    [FORWARD]: ['project transition:forward'],
    'project.transition_backward': ['project transition:backward'],
    'project.archived': ['project archive'],
    'project.assignment_changed': [
      'project_worker create',
      'project_worker create',
      'project_worker delete',
    ],
    'project.attachment_added': ['attachment attachment:add'],
    'project.message_added': ['project_message message:add'],
  } as const;
  const classes = Object.keys(EVENTS) as (keyof typeof EVENTS)[];

  /** What the reader is shown of `mine` and `other`: the seed has moves of its own. */
  async function shown(): Promise<string[]> {
    const { data, total } = await list(reader.token, 'recipientScope=true');
    expect(total).toBe(data.length);
    return data
      .filter((e) => [mine.label, other.label].includes(e.ancestorEntityLabel ?? ''))
      .map((e) => `${e.ancestorEntityLabel} ${e.entityType} ${e.action}`)
      .sort();
  }
  const of = (project: Project, ...events: (keyof typeof EVENTS)[]) =>
    events.flatMap((event) => EVENTS[event].map((entry) => `${project.label} ${entry}`));

  it.each(classes)('%s, for a named user', async (event) => {
    await createRule(owner, rule(event, { userIds: [reader.userId] }));
    expect(await shown()).toEqual([...of(mine, event), ...of(other, event)].sort());
  });

  it.each(classes)('%s, for the assigned workers of the project', async (event) => {
    await createRule(owner, rule(event, { includeAssignedWorkers: true }));
    expect(await shown()).toEqual(of(mine, event));
  });

  it.each<{ named: string; rules: () => ReturnType<typeof rule>[]; both: boolean }>([
    {
      named: 'a role of the caller',
      rules: () => [rule(FORWARD, { roles: ['worker'] })],
      both: true,
    },
    { named: 'a role of others', rules: () => [rule(FORWARD, { roles: ['owner'] })], both: false },
    { named: 'other users', rules: () => [rule(FORWARD, { userIds: [ids.owner] })], both: false },
    {
      named: 'the new status',
      rules: () => [rule(FORWARD, { stateFilter: 'geplant', userIds: [reader.userId] })],
      both: true,
    },
    {
      named: 'the old status',
      rules: () => [rule(FORWARD, { stateFilter: 'beauftragt', userIds: [reader.userId] })],
      both: false,
    },
    {
      named: 'a switched-off rule',
      rules: () => [rule(FORWARD, { enabled: false, userIds: [reader.userId] })],
      both: false,
    },
    {
      named: 'two rules at once: each entry once',
      rules: () => [
        rule(FORWARD, { roles: ['office'] }),
        rule(FORWARD, { includeAssignedWorkers: true }),
      ],
      both: true,
    },
    {
      named: 'an event without an entry',
      rules: () => [rule('backup.failed', { userIds: [reader.userId] })],
      both: false,
    },
    { named: 'no rule', rules: () => [], both: false },
  ])('forward moves under $named', async ({ rules, both }) => {
    for (const body of rules()) await createRule(owner, body);
    expect(await shown()).toEqual(both ? [...of(mine, FORWARD), ...of(other, FORWARD)].sort() : []);
  });

  it('a removed assignment takes the entries of the project out', async () => {
    await createRule(owner, rule(FORWARD, { includeAssignedWorkers: true }));
    expect(await shown()).toEqual(of(mine, FORWARD));
    const own = and(
      eq(projectWorkers.projectId, mine.id),
      eq(projectWorkers.userId, reader.userId),
    );
    await getDb().delete(projectWorkers).where(own);
    expect(await shown()).toEqual([]);
  });
});
