/**
 * AC-682 — a frame refetches the views behind it: project, attachment,
 * storage and data-exchange job. A reconnect runs the same handlers
 * (`sseClient.test.ts`). Invoices: `invoiceSseSubscription.test.ts`;
 * audit: the ActivityFeed tests.
 *
 * The subscriptions and stores are real; only the SSE client and the
 * store actions or API calls they end in are replaced.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  ATTACHMENT_CHANGED,
  DATA_EXCHANGE_JOB_CHANGED,
  PROJECT_CHANGED,
  STORAGE_USAGE_CHANGED,
} from '@/config/sseEvents';

// The storage store also refetches when the tab becomes visible.
vi.stubGlobal('document', { addEventListener: () => {}, removeEventListener: () => {} });

const handlers = new Map<string, Set<() => void>>();
vi.mock('@/sse/client', () => ({
  onSseEvent: (name: string, handler: () => void) => {
    const set = handlers.get(name) ?? new Set();
    handlers.set(name, set.add(handler));
    return () => set.delete(handler);
  },
}));

const api = vi.hoisted(() => ({
  storage: vi.fn(async () => ({ ok: true, data: {} })),
  importJob: vi.fn(async () => ({ ok: true, data: { job: null } })),
  exportJob: vi.fn(async () => ({ ok: true, data: { job: null } })),
}));
vi.mock('@/api/client', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  storageUsageApi: { getGlobal: api.storage },
  importJobApi: { getLatest: api.importJob },
  exportJobApi: { getLatest: api.exportJob },
}));

const { useProjectStore } = await import('@/state/projectStore');
const { useProjectManagementStore } = await import('@/state/projectManagementStore');
const { useAttachmentStore } = await import('@/state/attachmentStore');
const { useStorageUsageStore } = await import('@/state/storageUsageStore');
const { useImportJobStore } = await import('@/state/importJobStore');
const { useExportJobStore } = await import('@/state/exportJobStore');
const { subscribeProjectStoresToSse } = await import('@/state/projectSseSubscription');
const { subscribeAttachmentStoreToSse } = await import('@/state/attachmentSseSubscription');

const board = vi.fn(async () => {});
const management = vi.fn(async () => {});
const gallery = vi.fn(async (_projectId: string) => {});
const trash = vi.fn(async (_projectId: string) => ({ kind: 'ok' as const }));

const refetches = [board, management, gallery, trash, api.storage, api.importJob, api.exportJob];

let unsubscribe: () => void = () => {};

beforeEach(() => {
  handlers.clear();
  useProjectStore.setState({ fetchProjects: board });
  useProjectManagementStore.setState({ fetchProjects: management });
  useAttachmentStore.setState({
    byProject: { 'project-a': [], 'project-b': [] },
    hiddenByProject: { 'project-b': [] },
    fetchForProject: gallery,
    fetchTrashForProject: trash,
  });
});

afterEach(() => unsubscribe());

describe('AC-682: a frame refetches every view behind it', () => {
  it.each([
    [
      'project',
      PROJECT_CHANGED,
      subscribeProjectStoresToSse,
      [
        [board, [[]]],
        [management, [[]]],
      ],
    ],
    [
      'attachment',
      ATTACHMENT_CHANGED,
      subscribeAttachmentStoreToSse,
      // The Papierkorb only where it has been opened.
      [
        [gallery, [['project-a'], ['project-b']]],
        [trash, [['project-b']]],
      ],
    ],
    [
      'storage usage',
      STORAGE_USAGE_CHANGED,
      () => useStorageUsageStore.getState().subscribe(),
      [[api.storage, [[]]]],
    ],
    [
      'import job',
      DATA_EXCHANGE_JOB_CHANGED,
      () => useImportJobStore.getState().subscribe(),
      [[api.importJob, [[]]]],
    ],
    [
      'export job',
      DATA_EXCHANGE_JOB_CHANGED,
      () => useExportJobStore.getState().subscribe(),
      [[api.exportJob, [[]]]],
    ],
  ] as const)('%s', (_label, event, subscribe, expected) => {
    unsubscribe = subscribe();
    // The job and storage stores also fetch on subscribe.
    for (const refetch of refetches) refetch.mockClear();

    for (const handler of handlers.get(event) ?? []) handler();

    for (const refetch of refetches) {
      const want = expected.find(([fn]) => (fn as unknown) === refetch)?.[1] ?? [];
      expect(refetch.mock.calls).toEqual(want);
    }
  });
});
