/**
 * ActivityFeed — SSE-driven realtime refresh.
 *
 * The per-project activity feed previously only refetched on filterKey
 * change, so mutations that wrote audit rows without bumping the
 * parent project's `updatedAt` (attachment add / hide / restore,
 * invoice, customer) left the feed showing stale data until manual
 * reload.
 *
 * Fix: the feed subscribes to `audit_changed` on mount and refetches
 * the current filter via a ref so the subscription does not have to
 * retrigger on every filter change. This test pins:
 *
 *   1. Mount subscribes to `audit_changed` via `onSseEvent`.
 *   2. Firing the registered handler calls `auditApi.list` again
 *      (refetch with the same filters).
 *   3. Unmount runs the unsubscribe returned by `onSseEvent`.
 *   4. The handler reads the latest filters from the ref, so a
 *      filter change between mount and the next frame uses the new
 *      filters.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ReactElement } from 'react';
import { render, cleanup, act, fireEvent, screen, waitFor } from '@testing-library/react';
import type { ApiResult } from '@/api/client';
import type { AuditEntry, AuditListResponse, AuditListParams } from '@/domain/audit';

// Typed SSE bus mock — tests grab the registered handler for a given
// event name and dispatch through it.
type SseHandler = () => void;
const sseHandlers = new Map<string, Set<SseHandler>>();
const onSseEventMock = vi.fn((name: string, handler: SseHandler): (() => void) => {
  let set = sseHandlers.get(name);
  if (!set) {
    set = new Set();
    sseHandlers.set(name, set);
  }
  set.add(handler);
  return () => {
    set?.delete(handler);
  };
});

vi.mock('@/sse/client', () => ({
  onSseEvent: (name: string, handler: SseHandler) => onSseEventMock(name, handler),
}));

const listMock = vi.fn<(params?: AuditListParams) => Promise<ApiResult<AuditListResponse>>>();

vi.mock('@/api/client', async (importActual) => {
  const actual = (await importActual()) as Record<string, unknown>;
  return {
    ...actual,
    auditApi: {
      list: (...args: unknown[]) => listMock(...(args as Parameters<typeof listMock>)),
      get: vi.fn(),
    },
  };
});

const { ActivityFeed } = await import('@/ui/audit/ActivityFeed');

function ok<T>(data: T): ApiResult<T> {
  return { ok: true, data };
}

function emptyResponse(): AuditListResponse {
  return { data: [] as AuditEntry[], total: 0 };
}

beforeEach(() => {
  onSseEventMock.mockClear();
  listMock.mockReset();
  listMock.mockResolvedValue(ok(emptyResponse()));
  sseHandlers.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('AC-833: ActivityFeed — audit_changed SSE subscription', () => {
  it('subscribes to audit_changed on mount', () => {
    render(
      <ActivityFeed
        filters={{ ancestorType: 'project', ancestorId: 'p-1' }}
        filterKey="p-1"
        testId="activity-feed"
      />,
    );

    expect(onSseEventMock).toHaveBeenCalledWith('audit_changed', expect.any(Function));
    expect(sseHandlers.get('audit_changed')?.size).toBe(1);
  });

  it('refetches the list when an audit_changed frame arrives', async () => {
    render(
      <ActivityFeed
        filters={{ ancestorType: 'project', ancestorId: 'p-1' }}
        filterKey="p-1"
        testId="activity-feed"
      />,
    );

    // Initial mount-time fetch from the filterKey-driven effect.
    await vi.waitFor(() => expect(listMock).toHaveBeenCalledTimes(1));

    // Simulate one audit_changed frame.
    const handlers = sseHandlers.get('audit_changed');
    expect(handlers && handlers.size).toBe(1);
    for (const h of handlers!) h();

    await vi.waitFor(() => expect(listMock).toHaveBeenCalledTimes(2));
    // Both fetches carry the same project-scoped filter — proving the
    // SSE handler reuses the active filters rather than the default.
    const lastCall = listMock.mock.calls.at(-1)?.[0];
    expect(lastCall?.ancestorType).toBe('project');
    expect(lastCall?.ancestorId).toBe('p-1');
  });

  it('unsubscribes on unmount — no refetch after a frame arrives post-unmount', async () => {
    const { unmount } = render(
      <ActivityFeed
        filters={{ ancestorType: 'project', ancestorId: 'p-1' }}
        filterKey="p-1"
        testId="activity-feed"
      />,
    );

    await vi.waitFor(() => expect(listMock).toHaveBeenCalledTimes(1));
    expect(sseHandlers.get('audit_changed')?.size).toBe(1);

    unmount();

    // The unsubscribe from `onSseEvent` removed the handler.
    expect(sseHandlers.get('audit_changed')?.size ?? 0).toBe(0);

    // A frame arriving after unmount must not refetch (the only handler
    // we'd reach was removed by the cleanup). Defensive: dispatch
    // through whatever remains; nothing should call listMock again.
    const remaining = sseHandlers.get('audit_changed');
    if (remaining) for (const h of remaining) h();
    await new Promise<void>((r) => setImmediate(r));
    expect(listMock).toHaveBeenCalledTimes(1);
  });

  it('uses the latest filters when refetching — filter change between mount and frame is honored', async () => {
    // Render with filter A, change to filter B via a filterKey change,
    // then fire an audit_changed frame. The SSE-driven refetch must use
    // filter B (read through the ref), not the stale filter A.
    const { rerender } = render(
      <ActivityFeed
        filters={{ ancestorType: 'project', ancestorId: 'p-1' }}
        filterKey="p-1"
        testId="activity-feed"
      />,
    );

    await vi.waitFor(() => expect(listMock).toHaveBeenCalledTimes(1));

    rerender(
      <ActivityFeed
        filters={{ ancestorType: 'project', ancestorId: 'p-2' }}
        filterKey="p-2"
        testId="activity-feed"
      />,
    );

    // filterKey change fired its own refetch (the existing effect).
    await vi.waitFor(() => expect(listMock).toHaveBeenCalledTimes(2));

    // The SSE subscription must remain a single handler — it should not
    // re-subscribe on filter change.
    expect(onSseEventMock).toHaveBeenCalledTimes(1);
    expect(sseHandlers.get('audit_changed')?.size).toBe(1);

    // Fire a frame — refetch must carry the new filter (p-2).
    const handlers = sseHandlers.get('audit_changed');
    for (const h of handlers!) h();

    await vi.waitFor(() => expect(listMock).toHaveBeenCalledTimes(3));
    const lastCall = listMock.mock.calls.at(-1)?.[0];
    expect(lastCall?.ancestorId).toBe('p-2');
  });
});

describe('ActivityFeed — a reload keeps the older entries the user has loaded', () => {
  let total: number;
  const PROJECT = { ancestorType: 'project', ancestorId: 'p-1' } as const;
  const entry = (n: number): AuditEntry => ({
    id: `e-${n}`,
    createdAt: new Date(Date.UTC(2026, 0, 1) - n * 1000).toISOString(),
    actorId: null,
    actorKind: 'system',
    actorReason: 'test',
    actorDisplayName: null,
    entityType: 'customer',
    entityId: `c-${n}`,
    entityLabel: `Kunde ${n}`,
    ancestorEntityLabel: null,
    action: 'create',
    payload: null,
    correlationId: null,
  });
  const serve = async (params?: AuditListParams): Promise<ApiResult<AuditListResponse>> => {
    const offset = params?.offset ?? 0;
    const end = Math.min(offset + (params?.limit ?? 0), total);
    const data = Array.from({ length: end - offset }, (_, i) => entry(offset + i));
    return { ok: true, data: { data, total } };
  };
  const feed = (filterKey: string, filters: AuditListParams = PROJECT) => (
    <ActivityFeed
      filters={filters}
      filterKey={filterKey}
      testId="feed"
      loadOlderTestId="load-older"
    />
  );
  const rowCount = () => screen.queryAllByTestId(/^activity-feed-row-/).length;
  const loadOlder = () => fireEvent.click(screen.getByTestId('load-older'));
  const auditChanged = (times = 1) =>
    act(async () => {
      for (let i = 0; i < times; i++) {
        for (const handler of sseHandlers.get('audit_changed')!) handler();
      }
    });

  beforeEach(() => {
    total = 120;
    listMock.mockImplementation(serve);
  });

  it('#1479: on a live update, and when the project itself changes', async () => {
    const { rerender } = render(feed('p-1:v1'));
    await waitFor(() => expect(rowCount()).toBe(50));
    loadOlder();
    await waitFor(() => expect(rowCount()).toBe(100));
    loadOlder();
    await waitFor(() => expect(rowCount()).toBe(120));

    total = 121;
    await auditChanged();
    expect(rowCount()).toBe(121);

    await act(async () => rerender(feed('p-1:v2')));
    expect(rowCount()).toBe(121);
  });

  it.each([
    { overtakenBy: 'a live update', rows: 100, reload: () => auditChanged() },
    {
      overtakenBy: 'two live updates',
      rows: 100,
      reload: () => auditChanged(2),
    },
    {
      overtakenBy: 'another filter',
      rows: 50,
      reload: (rerender: (ui: ReactElement) => void) =>
        act(async () => rerender(feed('p-2', { ...PROJECT, ancestorId: 'p-2' }))),
    },
  ])(
    '#1479: "Ältere anzeigen" overtaken by $overtakenBy can be used again',
    async ({ rows, reload }) => {
      const { rerender } = render(feed('p-1'));
      await waitFor(() => expect(rowCount()).toBe(50));
      let answer!: () => void;
      const held = new Promise<void>((resolve) => (answer = resolve));
      listMock.mockImplementationOnce(async (params) => {
        await held;
        return serve(params);
      });
      loadOlder();
      await reload(rerender);
      await act(async () => answer());

      expect(rowCount()).toBe(rows);
      loadOlder();
      await waitFor(() => expect(rowCount()).toBe(Math.min(rows + 50, total)));
    },
  );
});
