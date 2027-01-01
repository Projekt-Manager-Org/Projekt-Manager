/**
 * Concurrent list fetches of every store that refetches (#1357, #1401, #1620):
 *
 *   1. The store's current `search` / `sortBy` / `sortDir` (and the
 *      project-store's `showArchived` / `assignedWorkerIds` /
 *      `includeUnassigned`) are forwarded to the API on every fetch.
 *      This is the contract behind "filters preserved across refetch"
 *      — SSE-driven and post-mutation refreshes read state, not
 *      defaults, so the user's current view survives.
 *
 *   2. An older answer never replaces a newer one; until the newer one is
 *      there, the older one is shown (AC-952).
 *
 *   3. A reload of the invoice list keeps the pages loaded (#1630).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ApiResult, ListInvoicesParams } from '@/api/client';
import { INVOICE_LIST_MAX } from '@/domain/invoice';
import { deferred } from '@/test/dialogInFlight';

const customerListMock = vi.fn();
const projectListMock = vi.fn();
const invoiceListMock = vi.fn();
const invoicesByProjectMock = vi.fn();
const invoiceByIdMock = vi.fn();
const attachmentListMock = vi.fn();
const trashListMock = vi.fn();
const messageListMock = vi.fn();
const storageUsageMock = vi.fn();
const unreadListMock = vi.fn();
const auditListMock = vi.fn();
const userListMock = vi.fn();

const sseHandlers = new Map<string, () => void>();
vi.mock('@/sse/client', () => ({
  onSseEvent: (name: string, handler: () => void) => {
    sseHandlers.set(name, handler);
    return () => sseHandlers.delete(name);
  },
}));

vi.mock('@/api/client', () => ({
  authApi: { me: vi.fn(), login: vi.fn(), logout: vi.fn() },
  projectApi: {
    list: (...args: unknown[]) => projectListMock(...args),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    purge: vi.fn(),
    restore: vi.fn(),
    updateDates: vi.fn(),
    transitionForward: vi.fn(),
    transitionBackward: vi.fn(),
    get: vi.fn(),
  },
  customerApi: {
    list: (...args: unknown[]) => customerListMock(...args),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    get: vi.fn(),
  },
  invoicesApi: {
    listYears: vi.fn(async () => ({ ok: true, data: { years: [] } })),
    list: (...args: unknown[]) => invoiceListMock(...args),
    listByProject: (...args: unknown[]) => invoicesByProjectMock(...args),
    getById: (...args: unknown[]) => invoiceByIdMock(...args),
  },
  attachmentApi: {
    list: (...args: unknown[]) => attachmentListMock(...args),
    listTrash: (...args: unknown[]) => trashListMock(...args),
  },
  messageApi: { list: (...args: unknown[]) => messageListMock(...args) },
  storageUsageApi: { getGlobal: () => storageUsageMock() },
  unreadApi: { list: () => unreadListMock() },
  workerApi: { list: vi.fn() },
  userApi: { list: () => userListMock() },
  auditApi: { list: (...args: unknown[]) => auditListMock(...args) },
}));

const { useCustomerStore } = await import('@/state/customerStore');
const { useProjectManagementStore } = await import('@/state/projectManagementStore');
const { useInvoiceListStore } = await import('@/state/invoiceListStore');
const { useInvoiceStore } = await import('@/state/invoiceStore');
const { useInvoiceDetailStore } = await import('@/state/invoiceDetailStore');
const { useAttachmentStore } = await import('@/state/attachmentStore');
const { useMessageStore } = await import('@/state/messageStore');
const { useStorageUsageStore } = await import('@/state/storageUsageStore');
const { useUnreadStore } = await import('@/state/unreadStore');
const { useProjectStore } = await import('@/state/projectStore');
const { useUserStore } = await import('@/state/userStore');
const { useAuthStore } = await import('@/state/authStore');
const { createAuditStore } = await import('@/state/auditStore');
const { subscribeInvoiceStoreToSse } = await import('@/state/invoiceSseSubscription');

let auditStore: ReturnType<typeof createAuditStore>;

beforeEach(() => {
  customerListMock.mockReset();
  projectListMock.mockReset();
  invoiceListMock.mockReset();
  auditListMock.mockReset();
  userListMock.mockReset();
  useCustomerStore.setState(useCustomerStore.getInitialState(), true);
  useProjectManagementStore.setState(useProjectManagementStore.getInitialState(), true);
  useProjectStore.setState(useProjectStore.getInitialState(), true);
  useInvoiceListStore.setState(useInvoiceListStore.getInitialState(), true);
  useUserStore.setState(useUserStore.getInitialState(), true);
  auditStore = createAuditStore();
});

describe('customerStore.fetchCustomers — preserves view state across refetch', () => {
  it('forwards current search/sortBy/sortDir from store state to the API', async () => {
    customerListMock.mockResolvedValue({
      ok: true,
      data: { customers: [], total: 0 },
    } satisfies ApiResult<{ customers: never[]; total: number }>);

    useCustomerStore.setState({ search: 'Müller', sortBy: 'city', sortDir: 'desc' });
    await useCustomerStore.getState().fetchCustomers();

    expect(customerListMock).toHaveBeenCalledTimes(1);
    expect(customerListMock).toHaveBeenCalledWith({
      search: 'Müller',
      sortBy: 'city',
      sortDir: 'desc',
    });
  });

  it('always forwards the explicit sort baseline (sortBy=name, sortDir=asc) even on empty search', async () => {
    customerListMock.mockResolvedValue({ ok: true, data: { customers: [], total: 0 } });

    await useCustomerStore.getState().fetchCustomers();

    expect(customerListMock).toHaveBeenCalledWith({ sortBy: 'name', sortDir: 'asc' });
  });

  it('drops whitespace-only search from the API call', async () => {
    customerListMock.mockResolvedValue({ ok: true, data: { customers: [], total: 0 } });

    useCustomerStore.setState({ search: '   ' });
    await useCustomerStore.getState().fetchCustomers();

    expect(customerListMock).toHaveBeenCalledWith({ sortBy: 'name', sortDir: 'asc' });
  });
});

describe('projectManagementStore.fetchProjects — preserves view state across refetch', () => {
  it('forwards search/sort/showArchived/assignedWorkerIds/includeUnassigned to the API', async () => {
    projectListMock.mockResolvedValue({ ok: true, data: { data: [], total: 0 } });

    useProjectManagementStore.setState({
      search: 'Fassade',
      sortBy: 'title',
      sortDir: 'desc',
      showArchived: true,
      assignedWorkerIds: ['u-1', 'u-2'],
      includeUnassigned: true,
    });
    await useProjectManagementStore.getState().fetchProjects();

    expect(projectListMock).toHaveBeenCalledTimes(1);
    expect(projectListMock).toHaveBeenCalledWith({
      search: 'Fassade',
      sortBy: 'title',
      sortDir: 'desc',
      includeArchived: true,
      assignedWorkerIds: ['u-1', 'u-2'],
      includeUnassigned: true,
    });
  });

  it('omits sort params when sortBy is null (historical default order)', async () => {
    projectListMock.mockResolvedValue({ ok: true, data: { data: [], total: 0 } });

    await useProjectManagementStore.getState().fetchProjects();

    expect(projectListMock).toHaveBeenCalledWith(undefined);
  });

  it('drops whitespace-only search from the API call', async () => {
    projectListMock.mockResolvedValue({ ok: true, data: { data: [], total: 0 } });

    useProjectManagementStore.setState({ search: '   ' });
    await useProjectManagementStore.getState().fetchProjects();

    expect(projectListMock).toHaveBeenCalledWith(undefined);
  });
});

/** The lists a view shows as a whole; `narrow` changes the search or a filter. */
const lists = [
  {
    name: 'projects of the board',
    mock: projectListMock,
    answer: (...ids: string[]) => ({ ok: true, data: { data: ids.map((id) => ({ id })) } }),
    fetch: () => useProjectStore.getState().fetchProjects(),
    shown: () => useProjectStore.getState().projects.map((p) => p.id),
    error: () => useProjectStore.getState().loadError,
    loading: () => useProjectStore.getState().loading,
  },
  {
    name: 'project list',
    mock: projectListMock,
    answer: (...ids: string[]) => ({ ok: true, data: { data: ids.map((id) => ({ id })) } }),
    fetch: () => useProjectManagementStore.getState().fetchProjects(),
    shown: () => useProjectManagementStore.getState().projects.map((p) => p.id),
    error: () => useProjectManagementStore.getState().loadError,
    loading: () => useProjectManagementStore.getState().loading,
    narrow: () => useProjectManagementStore.getState().setSearch('neu'),
  },
  {
    name: 'customer list',
    mock: customerListMock,
    answer: (...ids: string[]) => ({
      ok: true,
      data: { customers: ids.map((id) => ({ id })), total: ids.length },
    }),
    fetch: () => useCustomerStore.getState().fetchCustomers(),
    shown: () => useCustomerStore.getState().customers.map((c) => c.id),
    error: () => useCustomerStore.getState().loadError,
    loading: () => useCustomerStore.getState().loading,
    narrow: () => useCustomerStore.getState().setSearch('neu'),
  },
  {
    name: 'invoice list',
    mock: invoiceListMock,
    answer: (...ids: string[]) => ({
      ok: true,
      data: { data: ids.map((id) => ({ id })), total: ids.length },
    }),
    fetch: () => useInvoiceListStore.getState().fetch(),
    shown: () => useInvoiceListStore.getState().invoices.map((i) => i.id),
    error: () => useInvoiceListStore.getState().error,
    loading: () => useInvoiceListStore.getState().loading,
    narrow: () => useInvoiceListStore.getState().setFilter('status', 'draft'),
  },
  {
    name: 'activity',
    mock: auditListMock,
    answer: (...ids: string[]) => ({
      ok: true,
      data: { data: ids.map((id) => ({ id })), total: ids.length },
    }),
    fetch: () => auditStore.getState().fetchList(),
    shown: () => auditStore.getState().entries.map((e) => e.id),
    error: () => auditStore.getState().error,
    loading: () => auditStore.getState().loading,
    narrow: () => {
      auditListMock.mockReturnValueOnce(new Promise(() => {}));
      void auditStore.getState().fetchList({ action: 'create' });
    },
  },
];

const users = {
  name: 'user list',
  mock: userListMock,
  answer: (...ids: string[]) => ({
    ok: true,
    data: { users: ids.map((id) => ({ id })), total: ids.length },
  }),
  fetch: () => useUserStore.getState().fetchUsers(),
  shown: () => useUserStore.getState().users.map((u) => u.id),
  loading: () => useUserStore.getState().loading,
};

const FAILED = {
  ok: false,
  error: { code: 'SERVER_ERROR', message: 'stale-failure' },
  category: 'server_error',
  sessionExpired: false,
};

describe('AC-952: a list shows the newest answer that has arrived', () => {
  it.each(lists)('$name: also while a newer request runs', async (c) => {
    const [first, second] = [deferred<unknown>(), deferred<unknown>()];
    c.mock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const requests = [c.fetch(), c.fetch()];

    first.resolve(c.answer('first'));
    await requests[0];
    expect(c.shown()).toEqual(['first']);

    second.resolve(c.answer('second'));
    await requests[1];
    expect(c.shown()).toEqual(['second']);
  });

  it.each(lists)('$name: a reload neither hides a failure nor an empty list', async (c) => {
    for (const [answer, message] of [
      [FAILED, FAILED.error.message],
      [c.answer(), null],
    ]) {
      c.mock.mockResolvedValueOnce(answer).mockReturnValueOnce(new Promise(() => {}));
      await c.fetch();
      const before = { loading: c.loading(), error: c.error() };
      expect(before).toEqual({ loading: false, error: message });

      void c.fetch();

      // The customer list has no live updates: only its user reloads it.
      if (c.name !== 'customer list') {
        expect({ loading: c.loading(), error: c.error() }).toEqual(before);
      }
    }
  });

  it.each(lists.filter((c) => c.narrow))(
    '$name: no answer to an earlier search or filter',
    async (c) => {
      const earlier = deferred<unknown>();
      c.mock.mockReturnValueOnce(earlier.promise);
      const request = c.fetch();

      c.narrow!();
      earlier.resolve(c.answer('earlier'));
      await request;

      expect(c.shown()).toEqual([]);
      expect(c.loading()).toBe(true);
    },
  );
});

describe('#1620: the next user sees the loading state, not an answer of the previous one', () => {
  it.each([...lists.filter((c) => c.name !== 'activity'), users])('$name', async (c) => {
    const NEXT = { id: 'u-next' } as NonNullable<
      ReturnType<typeof useAuthStore.getState>['authUser']
    >;
    for (const late of [c.answer('previous'), { ...FAILED, sessionExpired: true }]) {
      const answer = deferred<unknown>();
      c.mock.mockReturnValueOnce(answer.promise);
      const request = c.fetch();

      useAuthStore.getState().handleSessionExpired();
      useAuthStore.setState({ authUser: NEXT });
      answer.resolve(late);
      await request;

      expect(c.shown()).toEqual([]);
      expect(c.loading()).toBe(true);
      expect(useAuthStore.getState().authUser).toBe(NEXT);
    }
  });
});

describe('invoiceListStore: paging and reloads', () => {
  const list = () => useInvoiceListStore.getState();
  const listedIds = () => list().invoices.map((i) => i.id);
  const ids = (count: number) => Array.from({ length: count }, (_, n) => `i-${n}`);

  /** The server's rows; `beforeAnswer` runs when a request has reached it. */
  let stored: string[];
  let beforeAnswer: (() => void) | undefined;
  /** Answers read the rows now and arrive with the returned function. */
  const holdNext = () => {
    const gate = deferred<void>();
    invoiceListMock.mockImplementationOnce(async (params: ListInvoicesParams) => {
      const answer = read(params);
      await gate.promise;
      return answer;
    });
    return () => gate.resolve();
  };
  const read = ({ offset = 0, limit = 50, status }: ListInvoicesParams) => {
    if (limit > INVOICE_LIST_MAX) return FAILED;
    const rows = status === 'draft' ? stored.filter((id) => id.startsWith('draft')) : stored;
    const data = rows.slice(offset, offset + limit).map((id) => ({ id }));
    return { ok: true, data: { data, total: rows.length } };
  };
  const showRows = async (count: number) => {
    await list().fetch();
    for (let shown = 50; shown < count; shown += 50) await list().fetchMore();
  };

  beforeEach(() => {
    stored = ids(600);
    beforeAnswer = undefined;
    invoiceListMock.mockImplementation(async (params: ListInvoicesParams) => {
      beforeAnswer?.();
      return read(params);
    });
  });

  it('#1630: a reload brings every loaded row up to date, another filter starts again', async () => {
    await showRows(100);
    stored = ['draft-new', ...stored];

    await list().fetch();
    expect(listedIds()).toEqual(stored.slice(0, 100));

    list().setFilter('status', 'draft');
    await list().fetch();
    expect(listedIds()).toEqual(['draft-new']);
    list().setFilter('status', null);
    await list().fetch();
    expect(listedIds()).toEqual(stored.slice(0, 50));
  });

  it('#1630: a list loaded to its end stays complete when it grows', async () => {
    stored = ids(82);
    await showRows(82);
    stored = ['draft-new', ...stored];

    await list().fetch();

    expect(listedIds()).toEqual(stored);
  });

  it.each([
    ['inserted above', () => (stored = ['new', ...stored])],
    ['removed above', () => (stored = stored.slice(1))],
    ['moved up', () => (stored = ['i-520', ...stored.filter((id) => id !== 'i-520')])],
  ])(
    '#1630: a list longer than one answer misses and repeats no row, also with one %s meanwhile',
    async (_, change) => {
      await showRows(550);
      let requests = 0;
      beforeAnswer = () => {
        if (++requests === 2) change();
      };

      await list().fetch();

      expect(requests).toBeGreaterThan(1);
      expect(listedIds()).toEqual(stored.slice(0, 550));
    },
  );

  it.each(['reload', 'next page'])(
    '#1630: a live update during `Weitere laden` keeps the next page, if the %s arrives first',
    async (first) => {
      await showRows(50);
      const answerMore = holdNext();
      const more = list().fetchMore();
      stored = ['draft-new', ...stored];
      const answerReload = holdNext();
      const reload = list().fetch();

      const arrivals = [
        { answer: answerReload, done: reload },
        { answer: answerMore, done: more },
      ];
      for (const { answer, done } of first === 'reload' ? arrivals : arrivals.reverse()) {
        answer();
        await done;
      }

      expect(listedIds()).toEqual(stored.slice(0, 100));
      expect(list().loading).toBe(false);
    },
  );

  it.each(['reload', 'next page'])(
    '#1630: `Weitere laden` during a live update loads the next page, if the %s arrives first',
    async (first) => {
      await showRows(50);
      const answerReload = holdNext();
      const reload = list().fetch();
      stored = ['draft-new', ...stored];
      const answerMore = holdNext();
      const more = list().fetchMore();

      const arrivals = [
        { answer: answerReload, done: reload },
        { answer: answerMore, done: more },
      ];
      for (const { answer, done } of first === 'reload' ? arrivals : arrivals.reverse()) {
        answer();
        await done;
      }

      expect(listedIds()).toEqual(stored.slice(0, 100));
      expect(list().loading).toBe(false);
    },
  );

  it('#1630: a filter picked during `Weitere laden` starts with its first page', async () => {
    await showRows(50);
    const answerMore = holdNext();
    const more = list().fetchMore();
    stored = [...Array.from({ length: 80 }, (_, n) => `draft-${n}`), ...stored];

    list().setFilter('status', 'draft');
    await list().fetch();
    answerMore();
    await more;

    expect(listedIds()).toEqual(stored.slice(0, 50));
    expect(list().loading).toBe(false);
  });

  it('#1630: a failed `Weitere laden` keeps the rows and can be repeated', async () => {
    await showRows(50);
    invoiceListMock.mockResolvedValueOnce(FAILED);

    await list().fetchMore();
    expect(listedIds()).toEqual(stored.slice(0, 50));
    expect(list().error).toBe(FAILED.error.message);

    await list().fetchMore();
    expect(listedIds()).toEqual(stored.slice(0, 100));
  });

  it('#1620: a change during the first load reloads the list', () => {
    invoiceListMock.mockReturnValue(new Promise(() => {}));
    const unsubscribe = subscribeInvoiceStoreToSse();
    void list().fetch();

    sseHandlers.get('invoice_changed')!();
    unsubscribe();

    expect(invoiceListMock).toHaveBeenCalledTimes(2);
  });
});

describe('AC-952: overlapping reloads — the newer answer stays (#1401)', () => {
  const rows = (id: string) => ({ ok: true, data: { data: [{ id }], total: 1 } });

  beforeEach(() => {
    useAttachmentStore.setState(useAttachmentStore.getInitialState(), true);
    useMessageStore.setState(useMessageStore.getInitialState(), true);
    useInvoiceStore.setState(useInvoiceStore.getInitialState(), true);
    useInvoiceDetailStore.setState(useInvoiceDetailStore.getInitialState(), true);
  });

  const cases = [
    ...lists,
    {
      name: 'attachments of a project',
      mock: attachmentListMock,
      answer: rows,
      fetch: () => useAttachmentStore.getState().fetchForProject('p-1'),
      shown: () => useAttachmentStore.getState().byProject['p-1'].map((a) => a.id),
      error: () => useAttachmentStore.getState().loadErrorByProject['p-1'],
    },
    {
      name: 'Papierkorb of a project',
      mock: trashListMock,
      answer: rows,
      fetch: () => useAttachmentStore.getState().fetchTrashForProject('p-1'),
      shown: () => useAttachmentStore.getState().hiddenByProject['p-1'].map((a) => a.id),
      error: () => undefined,
    },
    {
      name: 'messages of a project',
      mock: messageListMock,
      answer: rows,
      fetch: () => useMessageStore.getState().fetchForProject('p-1'),
      shown: () => useMessageStore.getState().byProject['p-1'].map((m) => m.id),
      error: () => useMessageStore.getState().loadErrorByProject['p-1'],
    },
    {
      name: 'invoices of a project',
      mock: invoicesByProjectMock,
      answer: rows,
      fetch: () => useInvoiceStore.getState().fetchByProject('p-1'),
      shown: () => useInvoiceStore.getState().byProject['p-1'].map((i) => i.id),
      error: () => useInvoiceStore.getState().errorByProject['p-1'],
    },
    {
      name: 'one open invoice',
      mock: invoiceByIdMock,
      // `cancellationOf` set: no second request for its Storno siblings.
      answer: (number: string) => ({ ok: true, data: { id: 'i-1', number, cancellationOf: 'o' } }),
      fetch: () => useInvoiceDetailStore.getState().fetch('i-1'),
      shown: () => [useInvoiceDetailStore.getState().byId['i-1'].number],
      error: () => useInvoiceDetailStore.getState().errorById['i-1'],
    },
    {
      name: 'storage totals',
      mock: storageUsageMock,
      answer: (total: string) => ({ ok: true, data: total }),
      fetch: () => useStorageUsageStore.getState().refresh(),
      shown: () => [useStorageUsageStore.getState().data],
      error: () => undefined,
    },
    {
      name: 'unread marks',
      mock: unreadListMock,
      answer: (id: string) => ({ ok: true, data: { projectIds: [id] } }),
      fetch: () => useUnreadStore.getState().fetch(),
      shown: () => [...useUnreadStore.getState().projectIds],
      error: () => useUnreadStore.getState().loadError,
    },
  ];

  it.each(cases)(
    '$name: an older answer or failure that arrives last changes nothing',
    async (c) => {
      for (const late of [c.answer('stale'), FAILED]) {
        const older = deferred<unknown>();
        c.mock.mockReturnValueOnce(older.promise).mockResolvedValueOnce(c.answer('fresh'));

        const first = c.fetch();
        await c.fetch();
        older.resolve(late);
        await first;

        expect(c.shown()).toEqual(['fresh']);
        expect(c.error() ?? null).toBeNull();
      }
    },
  );
});
