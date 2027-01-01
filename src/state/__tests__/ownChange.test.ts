/**
 * A change this user makes while lists are on their way (#1620). The server's
 * live event comes before its response, so a list that already holds the change
 * can be under way when the response arrives, beside one from before it.
 *
 * The API client is a small server: a change is stored at once, a list holds
 * what is stored when it is asked for, and the test decides when each arrives.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthUser } from '@/api/client';
import type { Customer, Project } from '@/domain/types';

const { db, underWay } = vi.hoisted(() => ({
  db: { projects: [] as Project[], customers: [] as Customer[], refuse: false },
  /** Answers not delivered yet, oldest first. */
  underWay: { lists: [] as (() => void)[], responses: [] as (() => void)[] },
}));

vi.mock('@/api/client', async (importActual) => {
  const answer = (queue: (() => void)[], data: unknown) =>
    new Promise((resolve) => {
      const sent = structuredClone(data);
      queue.push(() => resolve({ ok: true, data: sent }));
    });
  const store = (rows: 'projects' | 'customers', id: string, change: object) => {
    if (db.refuse) {
      const error = { code: 'SERVER_ERROR', message: 'Abgelehnt' };
      return new Promise((resolve) =>
        underWay.responses.push(() =>
          resolve({ ok: false, error, category: 'server_error', sessionExpired: false }),
        ),
      );
    }
    db[rows] = (db[rows] as { id: string }[]).map((row) =>
      row.id === id ? { ...row, ...change } : row,
    ) as never;
    return answer(
      underWay.responses,
      (db[rows] as { id: string }[]).find((row) => row.id === id),
    );
  };
  return {
    ...(await importActual<typeof import('@/api/client')>()),
    projectApi: {
      list: (params?: { includeArchived?: boolean }) =>
        answer(underWay.lists, {
          data: db.projects.filter((p) => params?.includeArchived || !p.deleted),
        }),
      get: (id: string) =>
        answer(
          underWay.responses,
          db.projects.find((p) => p.id === id),
        ),
      transitionForward: (id: string) => store('projects', id, { status: 'in_arbeit' }),
      update: vi.fn((id: string, { assignedWorkerIds, ...change }: Record<string, unknown>) =>
        store('projects', id, assignedWorkerIds ? { assignedWorkers: [ANNA] } : change),
      ),
      delete: (id: string) => store('projects', id, { deleted: true }),
      restore: (id: string) => store('projects', id, { deleted: false }),
    },
    customerApi: {
      list: () => answer(underWay.lists, { customers: db.customers, total: db.customers.length }),
      update: (id: string, _version: number, change: object) => store('customers', id, change),
      delete: (id: string) => {
        db.customers = db.customers.filter((c) => c.id !== id);
        return answer(underWay.responses, null);
      },
    },
    storageUsageApi: { getGlobal: vi.fn(() => new Promise(() => {})) },
  };
});

const { projectApi, storageUsageApi } = await import('@/api/client');
const { useAuthStore } = await import('@/state/authStore');
const { useCustomerStore } = await import('@/state/customerStore');
const { useProjectManagementStore } = await import('@/state/projectManagementStore');
const { useProjectStore } = await import('@/state/projectStore');

const ANNA = { userId: 'u-anna', displayName: 'Anna' };
const row = (id: string) =>
  ({
    id,
    status: 'geplant',
    title: 'alt',
    notes: 'alt',
    deleted: false,
    assignedWorkers: [],
  }) as unknown as Project;
const user = (id: string) => ({ id, roles: ['office'] }) as AuthUser;

const board = () => useProjectStore.getState();
const list = () => useProjectManagementStore.getState();
const customers = () => useCustomerStore.getState();

const settled = () => new Promise((resolve) => setTimeout(resolve));
/** Delivers the next answer of that queue. */
async function arrives(queue: (() => void)[]) {
  expect(queue).not.toHaveLength(0);
  queue.shift()!();
  await settled();
}
async function allListsArrive() {
  while (underWay.lists.length > 0) await arrives(underWay.lists);
}
const response = () => arrives(underWay.responses);

/** Another user's change, and the live event every stored change sends. */
const colleagueEdits = (change: Partial<Project>) => {
  db.projects = db.projects.map((p) => (p.id === 'x' ? { ...p, ...change } : p));
};
const liveEvent = () => {
  void board().fetchProjects();
  void list().fetchProjects();
};

beforeEach(async () => {
  useAuthStore.getState().handleSessionExpired();
  useAuthStore.setState({ authUser: user('u-1') });
  db.projects = [row('x'), row('y')];
  db.customers = [
    { id: 'k', name: 'alt' },
    { id: 'l', name: 'alt' },
  ] as Customer[];
  db.refuse = false;
  underWay.lists = [];
  underWay.responses = [];
  vi.mocked(projectApi.update).mockClear();
  liveEvent();
  void customers().fetchCustomers();
  await allListsArrive();
});

const moveX = () => board().transitionForward('x');
const assignX = () => void board().updateAssignedWorkers('x', [ANNA.userId], [ANNA]);

describe('#1620: a list from before a change of this user does not bring the old state back', () => {
  const changes = [
    { change: 'a transition', make: moveX, shown: () => board().projects },
    {
      change: 'an edit',
      make: () => void board().updateProject('x', { title: 'neu' }),
      shown: () => board().projects,
    },
    { change: 'an assignment', make: assignX, shown: () => board().projects },
    {
      change: 'archiving',
      make: () => void list().deleteProject('x'),
      shown: () => list().projects,
    },
    {
      change: 'a customer edit',
      make: () => void customers().updateCustomer('k', 1, { name: 'neu' }),
      shown: () => customers().customers,
    },
    {
      change: 'deleting a customer',
      make: () => void customers().deleteCustomer('k'),
      shown: () => customers().customers,
    },
  ];

  it.each(changes)('$change', async ({ make, shown }) => {
    const before = shown();
    liveEvent();
    void customers().fetchCustomers();
    const fromBefore = underWay.lists.splice(0);
    make();
    await settled();
    await response();
    const changed = shown();
    expect(changed).not.toEqual(before);

    while (fromBefore.length > 0) await arrives(fromBefore);
    expect(shown()).toEqual(changed);

    // What those lists held from others comes with a new one.
    expect(underWay.lists).not.toHaveLength(0);
  });
});

describe('AC-833: a list from after a change of this user is not held back by its response', () => {
  const active = () => db.projects.filter((p) => !p.deleted);

  it('a colleague edits the project this user moves', async () => {
    moveX();
    liveEvent();
    colleagueEdits({ title: 'von der Kollegin' });
    liveEvent();
    await response();

    await allListsArrive();

    expect(board().projects).toEqual(active());
  });

  it('two fields saved at once, the first response comes last', async () => {
    void board().updateProject('x', { title: 'neu' });
    void board().updateProject('x', { notes: 'neu' });
    liveEvent();
    underWay.responses.reverse();
    await response();
    await response();

    await allListsArrive();

    expect(board().projects).toEqual(active());
    expect(active()[0]).toMatchObject({ title: 'neu', notes: 'neu' });
  });

  it('a project restored on its page is in the project list', async () => {
    colleagueEdits({ deleted: true });
    liveEvent();
    await allListsArrive();

    void list().restoreProject('x');
    liveEvent();
    await response();
    await allListsArrive();

    expect(list().projects).toEqual(active());
    expect(active()).toHaveLength(2);
  });
});

describe('#1620: a change still running when another user takes over', () => {
  const signInAs = (id: string) => {
    useAuthStore.getState().handleSessionExpired();
    useAuthStore.setState({ authUser: user(id) });
  };

  it.each([
    ['a transition', moveX],
    ['an assignment', assignX],
  ])('%s: neither its row nor its failure reaches them', async (_change, make) => {
    for (const refuse of [false, true]) {
      db.refuse = refuse;
      make();
      await settled();
      signInAs(`u-next-${refuse}`);
      void board().fetchProjects();
      await response();

      expect(board().mutationError).toBeNull();
      await allListsArrive();
      expect(board().projects).toEqual(db.projects);
    }
  });

  it('an assignment waiting for the one before it is not sent in their name', async () => {
    assignX();
    assignX();
    await settled();
    signInAs('u-next');

    await response();

    expect(projectApi.update).toHaveBeenCalledTimes(1);
    expect(board().mutationInFlight).toEqual({});
  });

  it('their lists show an assignment stored meanwhile', async () => {
    assignX();
    await settled();
    signInAs('u-next');
    db.projects = [row('x'), row('y')];
    void board().fetchProjects();
    await allListsArrive();
    db.projects = [{ ...row('x'), assignedWorkers: [ANNA] } as Project, row('y')];
    void board().fetchProjects();

    await allListsArrive();
    await response();

    expect(board().projects).toEqual(db.projects);
  });

  it('a project opened by the previous one, which they may not see, stays away', async () => {
    void board().fetchProject('x');
    signInAs('u-next');
    db.projects = [row('y')];
    void board().fetchProjects();
    await allListsArrive();

    await response();

    expect(board().projects).toEqual([row('y')]);
  });
});

it.each([
  ['a customer edited', () => customers().updateCustomer('k', 1, { name: 'neu' })],
  ['a customer deleted', () => customers().deleteCustomer('k')],
  ['a project archived', () => list().deleteProject('x')],
])('#1620: %s, confirmed after the sign-out: nothing is asked for', async (_change, make) => {
  vi.mocked(storageUsageApi.getGlobal).mockClear();
  void make();
  useAuthStore.setState({ authUser: null });

  await response();

  // Each request would be refused, and the login screen would say that the session has expired.
  expect(underWay.lists).toHaveLength(0);
  expect(storageUsageApi.getGlobal).not.toHaveBeenCalled();
});

it('#1620: a list keeps an assignment not confirmed yet, beside the changes of others', async () => {
  db.refuse = true;
  assignX();
  await settled();
  colleagueEdits({ title: 'von der Kollegin' });
  liveEvent();

  await allListsArrive();

  expect(board().projects[0]).toEqual({ ...db.projects[0], assignedWorkers: [ANNA] });
});
