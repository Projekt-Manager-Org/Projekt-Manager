/**
 * Messages on a project (verification.md §15.35): what the server stores,
 * refuses and lists. Elsewhere, in the tables that hold every entity: the
 * retry (`idempotency.test.ts`), the audit entry (`audit-entries.test.ts`), the
 * event (`notification-event-classes.test.ts`), the archive
 * (`data-exchange-*-envelope.test.ts`), the gates of the routes
 * (`access-gate.test.ts`, `worker-scope-gate.test.ts`).
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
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
import {
  createProject,
  seedUserIds,
  succeeded,
  type SeedUser,
} from '../../test/fixtures/notificationEvents.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { MESSAGE_CHANGED } from '../../config/sseEvents.js';
import type { ProjectMessage } from '../../domain/types.js';
import { projectMessages } from '../db/schema.js';
import { subscribe, unsubscribe } from '../sse/bus.js';

const TEXT = 'Gerüst steht.\n\n  Nordseite ist noch feucht.';

let owner: string;
let office: string;
let worker: string;
let ids: Record<SeedUser, string>;

beforeAll(async () => {
  await startApp();
  owner = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
  office = await login(SEED_USERS.office.username, SEED_DEFAULT_PASSWORD);
  worker = await login(SEED_USERS.worker1.username, SEED_DEFAULT_PASSWORD);
  ids = await seedUserIds();
});

afterAll(stopApp);

const url = (projectId: string) => `/api/projects/${projectId}/messages`;
const send = (token: string, projectId: string, text: unknown = TEXT, more = {}) =>
  authPost(token, url(projectId), { text, ...more });
const list = async (token: string, projectId: string) =>
  (succeeded(await authGet(token, url(projectId))).json() as { data: ProjectMessage[] }).data;
const stored = (projectId: string) =>
  getDb().select().from(projectMessages).where(eq(projectMessages.projectId, projectId));
const auditCount = async () =>
  (await getDb().execute(sql`SELECT count(*)::int AS n FROM audit_log`)).rows[0]!.n as number;

/** The `message_changed` events `change` sends. */
async function changedEvents(change: () => Promise<unknown>): Promise<number> {
  const chunks: string[] = [];
  const connection = { write: (chunk: string) => void chunks.push(chunk) };
  subscribe(connection);
  try {
    await change();
  } finally {
    unsubscribe(connection);
  }
  return chunks.filter((chunk) => chunk.includes(`event: ${MESSAGE_CHANGED}\n`)).length;
}

describe('AC-896: what a sent message stores', () => {
  it('the text as sent, the signed-in user and the time of the server', async () => {
    const { id: projectId } = await createProject(owner, 'in_arbeit', [ids.worker1]);
    const before = Date.now();

    const res = await send(worker, projectId);

    expect(res.statusCode).toBe(201);
    const rows = await stored(projectId);
    expect(rows).toEqual([
      {
        id: expect.any(String) as string,
        projectId,
        text: TEXT,
        createdAt: expect.any(Date) as Date,
        createdBy: ids.worker1,
      },
    ]);
    const age = rows[0]!.createdAt.getTime() - before;
    expect(age).toBeGreaterThanOrEqual(-1000);
    expect(age).toBeLessThan(10_000);
    expect(res.json()).toEqual({
      id: rows[0]!.id,
      projectId,
      text: TEXT,
      createdAt: rows[0]!.createdAt.toISOString(),
      createdBy: { id: ids.worker1, displayName: SEED_USERS.worker1.displayName },
    });
  });

  it.each([
    ['an author', () => ({ createdBy: ids.owner })],
    ['a time', () => ({ createdAt: '2020-01-01T00:00:00.000Z' })],
  ])('%s in the request is refused', async (_what, more) => {
    const { id: projectId } = await createProject(owner, 'in_arbeit');
    expect((await send(office, projectId, TEXT, more())).statusCode).toBe(422);
    expect(await stored(projectId)).toEqual([]);
  });
});

describe('AC-897: the limits of a text', () => {
  // An emoji is one character, though two UTF-16 units.
  it.each([
    ['2,000 characters', '🎨'.repeat(2000), 201],
    ['2,001 characters', 'a'.repeat(2001), 422],
    ['no character', '', 422],
    ['blank space only', ' \n\t\u00a0', 422],
    ['one character among blank space', '\n.\n', 201],
    ['no text', null, 422],
  ])('%s', async (_label, text, status) => {
    const { id: projectId } = await createProject(owner, 'in_arbeit');
    const entries = await auditCount();

    const res = await send(owner, projectId, text);

    expect(res.statusCode).toBe(status);
    if (status === 422) expect(res.json().code).toBe('VALIDATION_ERROR');
    const accepted = status === 201;
    expect((await stored(projectId)).map((row) => row.text)).toEqual(accepted ? [text] : []);
    expect(await auditCount()).toBe(entries + (accepted ? 1 : 0));
  });
});

describe('AC-898: the messages of a project', () => {
  it('all of them and no other project’s, oldest first', async () => {
    const { id: projectId } = await createProject(owner, 'in_arbeit', [ids.worker1]);
    const { id: otherId } = await createProject(owner, 'in_arbeit', [ids.worker1]);
    await send(owner, otherId, 'Falsches Projekt');
    // Not in the order they were stored, and more than a page would hold.
    await getDb()
      .insert(projectMessages)
      .values(
        Array.from({ length: 120 }, (_, i) => ({
          projectId,
          text: `Nachricht ${(i * 7) % 120}`,
          createdAt: new Date(Date.UTC(2026, 0, 5, 7, (i * 7) % 120)),
          createdBy: ids.office,
        })),
      );
    const expected = Array.from({ length: 120 }, (_, i) => `Nachricht ${i}`);

    for (const token of [office, worker]) {
      expect((await list(token, projectId)).map((m) => m.text)).toEqual(expected);
    }
  });

  it('with the name an author has now, and none once the author is deleted (AC-567)', async () => {
    const { userId, token } = await createTestUserSession({ roles: ['office'] });
    const { id: projectId } = await createProject(owner, 'in_arbeit');
    succeeded(await send(token, projectId));
    const authors = async () => (await list(owner, projectId)).map((m) => m.createdBy);

    succeeded(await authPatch(owner, `/api/users/${userId}`, { displayName: 'Neu Benannt' }));
    expect(await authors()).toEqual([{ id: userId, displayName: 'Neu Benannt' }]);

    succeeded(await authDelete(owner, `/api/users/${userId}`));
    expect(await authors()).toEqual([null]);
    expect((await list(owner, projectId)).map((m) => m.text)).toEqual([TEXT]);
  });
});

describe('AC-826: an archived project', () => {
  it('refuses a new message as not found, and still lists the earlier ones', async () => {
    const { id: projectId } = await createProject(owner, 'in_arbeit', [ids.worker1]);
    succeeded(await send(office, projectId));
    succeeded(await authDelete(owner, `/api/projects/${projectId}`));
    const entries = await auditCount();

    for (const token of [owner, worker]) {
      const res = await send(token, projectId, 'Zu spät');
      expect(res.statusCode).toBe(404);
      expect(res.json().code).toBe('NOT_FOUND');
    }

    expect(await auditCount()).toBe(entries);
    // AC-898: archived or not.
    for (const token of [owner, worker]) {
      expect((await list(token, projectId)).map((m) => m.text)).toEqual([TEXT]);
    }
  });

  it('AC-811: answers the retry of a message stored before', async () => {
    const { id: projectId } = await createProject(owner, 'in_arbeit');
    const id = randomUUID();
    const first = succeeded(await send(office, projectId, TEXT, { id }));
    succeeded(await authDelete(owner, `/api/projects/${projectId}`));

    const retry = await send(office, projectId, TEXT, { id });

    expect(retry.statusCode).toBe(201);
    expect(retry.json()).toEqual(first.json());
    expect(await stored(projectId)).toHaveLength(1);
  });
});

it('a project that does not exist has no messages and takes none', async () => {
  expect((await authGet(owner, url(randomUUID()))).statusCode).toBe(404);
  expect((await send(owner, randomUUID())).statusCode).toBe(404);
});

describe('AC-767: a worker and a project they are not assigned to', () => {
  it('reads no message and stores none, not even one written before the assignment ended', async () => {
    const { id: projectId } = await createProject(owner, 'in_arbeit', [ids.worker1]);
    const id = randomUUID();
    succeeded(await send(worker, projectId, TEXT, { id }));
    succeeded(await authPatch(owner, `/api/projects/${projectId}`, { assignedWorkerIds: [] }));

    for (const res of [
      await authGet(worker, url(projectId)),
      await send(worker, projectId),
      await send(worker, projectId, TEXT, { id }),
    ]) {
      expect(res.statusCode).toBe(403);
      expect(res.body).not.toContain('Gerüst');
    }
    expect(await stored(projectId)).toHaveLength(1);
  });
});

describe('AC-127: the ID of a stored message, reused', () => {
  it.each<
    [string, (projectId: string, id: string) => Promise<{ statusCode: number; body: string }>]
  >([
    ['with another text', (projectId, id) => send(worker, projectId, 'Anders', { id })],
    ['by another user', (projectId, id) => send(office, projectId, TEXT, { id })],
    [
      'on another project',
      async (_projectId, id) => {
        const other = await createProject(owner, 'in_arbeit', [ids.worker1]);
        return send(worker, other.id, TEXT, { id });
      },
    ],
  ])('%s is refused as an idempotency conflict and changes nothing', async (_label, again) => {
    const { id: projectId } = await createProject(owner, 'in_arbeit', [ids.worker1]);
    const id = randomUUID();
    succeeded(await send(worker, projectId, TEXT, { id }));
    const before = await stored(projectId);

    const res = await again(projectId, id);

    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).code).toBe('IDEMPOTENCY_CONFLICT');
    expect(res.body).not.toContain('Gerüst');
    expect(await stored(projectId)).toEqual(before);
  });
});

describe('AC-502, AC-531: the messages of an archived project go', () => {
  it.each<[string, (projectId: string) => Promise<unknown>]>([
    ['with the project', (projectId) => authDelete(owner, `/api/projects/${projectId}/purge`)],
    [
      'with its customer',
      async (projectId) => {
        const customer = succeeded(await authPost(owner, '/api/customers', { name: 'Kurz GmbH' }));
        const customerId = (customer.json() as { id: string }).id;
        await getDb().execute(
          sql`UPDATE projects SET customer_id = ${customerId} WHERE id = ${projectId}`,
        );
        succeeded(await authDelete(owner, `/api/customers/${customerId}`));
      },
    ],
  ])('%s, and no other project’s', async (_label, remove) => {
    const { id: projectId } = await createProject(owner, 'in_arbeit');
    const { id: otherId } = await createProject(owner, 'in_arbeit');
    succeeded(await send(owner, projectId));
    succeeded(await send(owner, otherId));
    succeeded(await authDelete(owner, `/api/projects/${projectId}`));

    await remove(projectId);

    expect((await authGet(owner, `/api/projects/${projectId}`)).statusCode).toBe(404);
    expect(await stored(projectId)).toEqual([]);
    expect(await stored(otherId)).toHaveLength(1);
  });
});

describe('AC-833: what tells the open views', () => {
  it('a new message, once; neither its retry nor a refused one', async () => {
    const { id: projectId } = await createProject(owner, 'in_arbeit');
    const id = randomUUID();
    const sent = () => send(office, projectId, TEXT, { id });
    expect(await changedEvents(sent)).toBe(1);
    expect(await changedEvents(sent)).toBe(0);
    expect(await changedEvents(() => send(office, projectId, ' '))).toBe(0);
  });

  it('an author who is renamed or deleted', async () => {
    const { userId } = await createTestUserSession({ roles: ['office'] });
    const user = `/api/users/${userId}`;
    expect(await changedEvents(() => authPatch(owner, user, { displayName: 'Anders' }))).toBe(1);
    expect(await changedEvents(() => authDelete(owner, user))).toBe(1);
  });
});
