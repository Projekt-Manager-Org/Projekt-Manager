/**
 * Concurrent list-fetch correctness for `customerStore.fetchCustomers`,
 * `projectManagementStore.fetchProjects` and (item 2 only)
 * `invoiceListStore.fetch` / `fetchMore` (#1357), the per-project and
 * per-invoice fetches (#1401) and the storage totals:
 *
 *   1. The store's current `search` / `sortBy` / `sortDir` (and the
 *      project-store's `showArchived` / `assignedWorkerIds` /
 *      `includeUnassigned`) are forwarded to the API on every fetch.
 *      This is the contract behind "filters preserved across refetch"
 *      — SSE-driven and post-mutation refreshes read state, not
 *      defaults, so the user's current view survives.
 *
 *   2. When a second fetch is issued before the first resolves, the
 *      older response is dropped. Without the monotonic guard, a slow
 *      stale response would overwrite a fresher list — the exact bug
 *      that drove the store-lifting refactor.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ApiResult } from '@/api/client';
import type { Invoice } from '@/domain/invoice';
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
  userApi: { list: vi.fn() },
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

beforeEach(() => {
  customerListMock.mockReset();
  projectListMock.mockReset();
  invoiceListMock.mockReset();
  useCustomerStore.setState({
    customers: [],
    total: 0,
    error: null,
    loading: false,
    search: '',
    sortBy: 'name',
    sortDir: 'asc',
  });
  useProjectManagementStore.setState({
    projects: [],
    error: null,
    loading: false,
    showArchived: false,
    assignedWorkerIds: [],
    includeUnassigned: false,
    search: '',
    sortBy: null,
    sortDir: 'asc',
  });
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

describe('customerStore.fetchCustomers — drops superseded responses', () => {
  it('discards an older response that arrives after a newer fetch has resolved', async () => {
    // Two fetches: the FIRST is held until after the second resolves, so
    // its (stale) data must not clobber the fresh list.
    let resolveFirst: (
      v: ApiResult<{ customers: { id: string; name: string }[]; total: number }>,
    ) => void;
    const firstPromise = new Promise<
      ApiResult<{ customers: { id: string; name: string }[]; total: number }>
    >((resolve) => {
      resolveFirst = resolve;
    });
    customerListMock.mockReturnValueOnce(firstPromise).mockResolvedValueOnce({
      ok: true,
      data: { customers: [{ id: 'fresh-1', name: 'Fresh' }], total: 1 },
    });

    const first = useCustomerStore.getState().fetchCustomers();
    const second = useCustomerStore.getState().fetchCustomers();

    // Second resolves first — fresh data lands.
    await second;
    expect(useCustomerStore.getState().customers).toEqual([{ id: 'fresh-1', name: 'Fresh' }]);
    expect(useCustomerStore.getState().total).toBe(1);

    // Now resolve the older fetch with stale data. The store must reject it.
    resolveFirst!({
      ok: true,
      data: { customers: [{ id: 'stale-1', name: 'Stale' }], total: 1 },
    });
    await first;

    expect(useCustomerStore.getState().customers).toEqual([{ id: 'fresh-1', name: 'Fresh' }]);
    expect(useCustomerStore.getState().total).toBe(1);
  });

  it('does not flash an error from a superseded failing fetch', async () => {
    let resolveFirst: (v: ApiResult<{ customers: never[]; total: number }>) => void;
    const firstPromise = new Promise<ApiResult<{ customers: never[]; total: number }>>(
      (resolve) => {
        resolveFirst = resolve;
      },
    );
    customerListMock
      .mockReturnValueOnce(firstPromise)
      .mockResolvedValueOnce({ ok: true, data: { customers: [], total: 0 } });

    const first = useCustomerStore.getState().fetchCustomers();
    const second = useCustomerStore.getState().fetchCustomers();
    await second;

    // Older fetch fails after the newer one succeeded — error must not surface.
    resolveFirst!({
      ok: false,
      error: { code: 'SERVER_ERROR', message: 'stale-failure' },
      category: 'server_error',
      sessionExpired: false,
    });
    await first;

    expect(useCustomerStore.getState().error).toBeNull();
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

describe('projectManagementStore.fetchProjects — drops superseded responses', () => {
  it('discards an older response that arrives after a newer fetch has resolved', async () => {
    let resolveFirst: (v: ApiResult<{ data: { id: string }[]; total: number }>) => void;
    const firstPromise = new Promise<ApiResult<{ data: { id: string }[]; total: number }>>(
      (resolve) => {
        resolveFirst = resolve;
      },
    );
    projectListMock
      .mockReturnValueOnce(firstPromise)
      .mockResolvedValueOnce({ ok: true, data: { data: [{ id: 'fresh-1' }], total: 1 } });

    const first = useProjectManagementStore.getState().fetchProjects();
    const second = useProjectManagementStore.getState().fetchProjects();

    await second;
    expect(useProjectManagementStore.getState().projects).toEqual([{ id: 'fresh-1' }]);

    resolveFirst!({ ok: true, data: { data: [{ id: 'stale-1' }], total: 1 } });
    await first;

    expect(useProjectManagementStore.getState().projects).toEqual([{ id: 'fresh-1' }]);
  });
});

describe('#1357: invoiceListStore — drops superseded responses', () => {
  type InvoicePage = ApiResult<{ data: Invoice[]; total: number }>;
  const page = (id: string, total: number): InvoicePage => ({
    ok: true,
    data: { data: [{ id } as Invoice], total },
  });
  const listedIds = () => useInvoiceListStore.getState().invoices.map((i) => i.id);

  beforeEach(() => {
    useInvoiceListStore.setState({ invoices: [], total: 0, loading: false, error: null });
  });

  it('fetch: an older response that arrives last does not replace the newer list', async () => {
    const older = deferred<InvoicePage>();
    invoiceListMock.mockReturnValueOnce(older.promise).mockResolvedValueOnce(page('fresh', 1));

    const first = useInvoiceListStore.getState().fetch();
    await useInvoiceListStore.getState().fetch();
    older.resolve(page('stale', 1));
    await first;

    expect(listedIds()).toEqual(['fresh']);
  });

  it('fetchMore: a page requested before a newer fetch is not appended to its list', async () => {
    const olderPage = deferred<InvoicePage>();
    invoiceListMock.mockReturnValueOnce(olderPage.promise).mockResolvedValueOnce(page('fresh', 1));
    useInvoiceListStore.setState({ invoices: [{ id: 'first-page' } as Invoice], total: 2 });

    const more = useInvoiceListStore.getState().fetchMore();
    await useInvoiceListStore.getState().fetch();
    olderPage.resolve(page('stale', 2));
    await more;

    expect(listedIds()).toEqual(['fresh']);
  });
});

describe('#1401: live refetches — the newer answer stays', () => {
  const rows = (id: string) => ({ ok: true, data: { data: [{ id }], total: 1 } });
  const FAILED = {
    ok: false,
    error: { code: 'SERVER_ERROR', message: 'stale-failure' },
    category: 'server_error',
    sessionExpired: false,
  };

  beforeEach(() => {
    useAttachmentStore.setState(useAttachmentStore.getInitialState(), true);
    useMessageStore.setState(useMessageStore.getInitialState(), true);
    useInvoiceStore.setState(useInvoiceStore.getInitialState(), true);
    useInvoiceDetailStore.setState(useInvoiceDetailStore.getInitialState(), true);
  });

  const cases = [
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
