/** Activity feed: live updates, paging, failures and Details, in each of its layouts. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ReactElement } from 'react';
import { render, cleanup, act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { ApiResult } from '@/api/client';
import type { AuditEntry, AuditListResponse, AuditListParams } from '@/domain/audit';
import { STRINGS } from '@/config/strings';
import { auditEntries, auditEntry, auditPage } from '@/test/fixtures/auditEntries';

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
  const serve = async (params?: AuditListParams) => auditPage(auditEntries(total), params);
  const feed = (filterKey: string, filters: AuditListParams = PROJECT) => (
    <ActivityFeed filters={filters} filterKey={filterKey} testId="feed" />
  );
  const rowCount = () => screen.queryAllByTestId(/^activity-feed-row-/).length;
  const loadOlder = () =>
    fireEvent.click(screen.getByRole('button', { name: STRINGS.audit.loadOlder }));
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

  it('AC-628: "Ältere anzeigen" during a live update shows the new and the older entries', async () => {
    const entries = auditEntries(120);
    const answer = async (params?: AuditListParams) => auditPage(entries, params);
    listMock.mockImplementation(answer);
    render(feed('p-1'));
    await waitFor(() => expect(rowCount()).toBe(50));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    listMock.mockImplementationOnce((params) => held.then(() => answer(params)));
    entries.unshift(auditEntry({ id: 'new' }));
    await auditChanged();

    loadOlder();
    await waitFor(() => expect(rowCount()).toBeGreaterThan(50));
    await act(async () => release());

    expect(rowCount()).toBe(100);
    expect(screen.getByTestId('activity-feed-row-new')).toBeInTheDocument();
  });
});

/** Of the user's own notifications, and one more. */
const FILTERS: AuditListParams = { action: 'create', recipientScope: true };

describe.each(['list', 'table', 'compact'] as const)('ActivityFeed — as a %s', (layout) => {
  const rowIds = () =>
    screen.queryAllByTestId(/^activity-feed-row-/).map((row) => row.dataset.testid!.slice(18));
  const loadOlder = () => screen.queryByRole('button', { name: STRINGS.audit.loadOlder });
  const open = () =>
    render(<ActivityFeed filters={FILTERS} filterKey="k" testId="feed" layout={layout} />);

  it('AC-628: Ältere anzeigen adds the next older entries below, until there are none', async () => {
    const entries = auditEntries(120);
    const ids = (count: number) => entries.slice(0, count).map((e) => e.id);
    listMock.mockImplementation(async (params) => auditPage(entries, params));
    open();
    await waitFor(() => expect(rowIds()).toEqual(ids(50)));

    fireEvent.click(loadOlder()!);
    await waitFor(() => expect(rowIds()).toEqual(ids(100)));
    fireEvent.click(loadOlder()!);
    await waitFor(() => expect(rowIds()).toEqual(ids(120)));

    expect(loadOlder()).not.toBeInTheDocument();
    for (const [params] of listMock.mock.calls) expect(params).toMatchObject(FILTERS);
  });

  it('AC-628: an entry recorded in the meantime makes Ältere anzeigen repeat none', async () => {
    const entries = auditEntries(120);
    listMock.mockImplementation(async (params) => auditPage(entries, params));
    open();
    await waitFor(() => expect(rowIds()).toHaveLength(50));

    entries.unshift(auditEntry({ id: 'new' }));
    fireEvent.click(loadOlder()!);
    await waitFor(() => expect(rowIds()).toEqual(entries.slice(1, 100).map((e) => e.id)));
  });

  const message = STRINGS.errors.networkError;
  const failed: ApiResult<AuditListResponse> = {
    ok: false,
    sessionExpired: false,
    category: 'network',
    error: { code: 'NETWORK_ERROR', message },
  };

  it('AC-951: until the first answer it says that it is loading, not that there is nothing', () => {
    listMock.mockReturnValue(new Promise(() => {}));
    open();
    expect(screen.getByText(STRINGS.ui.loading)).toBeInTheDocument();
    expect(screen.queryByText(STRINGS.audit.emptyState)).not.toBeInTheDocument();
  });

  it('AC-864: a failed load shows its message, not an empty list', async () => {
    listMock.mockResolvedValue(failed);
    open();
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.queryByText(STRINGS.audit.emptyState)).not.toBeInTheDocument();
    expect(screen.queryByText(STRINGS.ui.loading)).not.toBeInTheDocument();
  });

  it('AC-864: a failed Ältere anzeigen shows its message', async () => {
    listMock.mockResolvedValueOnce(auditPage(auditEntries(120), { limit: 50 }));
    listMock.mockResolvedValue(failed);
    open();
    await waitFor(() => expect(loadOlder()).toBeInTheDocument());
    fireEvent.click(loadOlder()!);
    expect(await screen.findByText(message)).toBeInTheDocument();
  });
});

async function showEntry(payload: unknown, layout: 'list' | 'table' = 'list') {
  listMock.mockResolvedValue(auditPage([auditEntry({ action: 'update', payload })]));
  render(<ActivityFeed filters={{}} filterKey="k" testId="feed" layout={layout} />);
  await screen.findByTestId('activity-feed-row-audit-1');
}

async function openDetails(payload: unknown, layout?: 'list' | 'table') {
  await showEntry(payload, layout);
  fireEvent.click(screen.getByRole('button', { name: STRINGS.audit.detailsShow }));
}

/** The text of each cell of the opened details, row by row, without the header. */
function detailRows() {
  const table = within(screen.getByTestId('activity-feed-drawer-content')).getByRole('table');
  return within(table)
    .getAllByRole('row')
    .map((row) =>
      within(row)
        .queryAllByRole('cell')
        .map((cell) => cell.textContent.replaceAll('\u00a0', ' ')),
    )
    .filter((cells) => cells.length > 0);
}

describe.each(['list', 'table'] as const)('AC-186: Details anzeigen in the %s', (layout) => {
  it('shows each updated field before and after, in German', async () => {
    await openDetails(
      {
        before: { notes: 'Leiter', plannedStart: null },
        after: { notes: 'Pumpe', plannedStart: '2026-05-04T00:00:00.000Z', title: 'Fassade' },
      },
      layout,
    );
    expect(detailRows()).toEqual([
      ['Notizen', 'Leiter', 'Pumpe'],
      ['Beginn', '—', '04.05.2026'],
      ['Titel', '—', 'Fassade'],
    ]);

    fireEvent.click(screen.getByRole('button', { name: STRINGS.audit.detailsHide }));
    expect(screen.queryByTestId('activity-feed-drawer-content')).not.toBeInTheDocument();
  });

  it('is not offered on an entry without details', async () => {
    await showEntry({ before: {}, after: {} }, layout);
    expect(
      screen.queryByRole('button', { name: STRINGS.audit.detailsShow }),
    ).not.toBeInTheDocument();
  });
});

describe('AC-186: the details of an entry', () => {
  it('shows the values of a deletion', async () => {
    await openDetails({ before: { name: 'Huber' }, after: {} });
    expect(detailRows()).toEqual([['Name', 'Huber', '—']]);
  });

  it('shows the counts of an export', async () => {
    await openDetails({ filesTotal: 12, filesDone: 11, bytesDone: 2048, filesMissing: 1 });
    expect(detailRows()).toEqual([
      ['Dateien gesamt', '12'],
      ['Dateien im Archiv', '11'],
      ['Größe der Dateien', '2 KB'],
      ['Fehlende Dateien', '1'],
    ]);
  });

  it('leaves out internal IDs', async () => {
    await openDetails({
      before: {},
      after: { projectId: 'p-1', userId: 'u-1', displayName: 'Jan' },
    });
    expect(detailRows()).toEqual([['Anzeigename', '—', 'Jan']]);
  });

  const address = { street: 'Domplatz 1', zip: '50667', city: 'Köln' };

  // User-facing text is German (kickoff.md § Done when).
  it.each([
    ['status', 'in_arbeit', 'In Arbeit'],
    ['status', 'draft', 'Entwurf'],
    ['statusChangedAt', '2026-05-04T22:30:00.000Z', '05.05.2026 00:30'],
    ['hiddenAt', '2026-05-04T22:30:00.000Z', '05.05.2026 00:30'],
    ['issueDate', '2026-05-04T00:00:00.000Z', '04.05.2026'],
    ['performanceDate', '2026-05-04T00:00:00.000Z', '04.05.2026'],
    ['mimeType', 'application/pdf', 'PDF'],
    ['sizeBytes', 2048, '2 KB'],
    ['profile', 'zugferd-en16931', 'ZUGFeRD (EN 16931)'],
    ['defaultTaxMode', 'standard', 'Regulär'],
    ['estimatedValue', '8500.00', '8.500,00 €'],
    ['active', false, 'Nein'],
    ['roles', ['owner', 'office'], 'Inhaber, Büro'],
    ['label', 'aufmass', 'Aufmaß'],
    ['taxMode', 'reverse_charge', 'Reverse-Charge §13b'],
    ['siteAddress', address, 'Domplatz 1, 50667 Köln'],
    ['address', { street: '', zip: '', city: '' }, '—'],
    ['companyName', '', '—'],
    ['lines', [], '—'],
    [
      'issuer',
      { companyName: 'Berger', address },
      'Firmenname: Berger\nAdresse: Domplatz 1, 50667 Köln',
    ],
    [
      'recipient',
      { name: 'Huber', address, ustId: null },
      'Name: Huber\nAdresse: Domplatz 1, 50667 Köln\nUSt-IdNr.: —',
    ],
    [
      'lines',
      [
        {
          description: 'Gerüst',
          quantity: 1.5,
          unit: 'Woche',
          unitPrice: 850,
          lineTotal: 1275,
          taxRate: 19,
        },
      ],
      'Gerüst: 1,5 Woche × 850,00 € = 1.275,00 €, MwSt 19%',
    ],
    [
      'totals',
      {
        perRate: [{ taxRate: 19, netSubtotal: 100, taxAmount: 19 }],
        netGrandTotal: 100,
        taxGrandTotal: 19,
        grossGrandTotal: 119,
      },
      'Nettosumme: 100,00 €\nMwSt 19%: 19,00 €\nBruttosumme: 119,00 €',
    ],
    [
      'deductions',
      [false, true].map((cancelled) => ({
        invoiceId: 'a-1',
        number: 'RE-2026-0001',
        issueDate: '2026-03-02',
        cancelled,
        received: 900,
        perRate: [{ taxRate: 19, net: 756.3 }],
      })),
      'RE-2026-0001, 02.03.2026: Erhalten (€ brutto) 900,00 €\nRE-2026-0001, 02.03.2026, Storniert: Erhalten (€ brutto) 900,00 €',
    ],
  ])('shows a recorded %s (%j) in German', async (key, value, shown) => {
    await openDetails({ before: {}, after: { [key]: value } });
    expect(detailRows()[0]?.[2]).toBe(shown);
  });
});

it('AC-624: the project activity feed names who made each change', async () => {
  const user = auditEntry({ id: 'user' });
  const system = auditEntry({ id: 'system', actorKind: 'system', actorReason: 'hidden-reaper' });
  listMock.mockResolvedValue(auditPage([user, system]));
  render(<ActivityFeed filters={{}} filterKey="k" testId="feed" />);
  expect(await screen.findByTestId('activity-feed-row-user')).toHaveTextContent('Ola Owner');
  expect(screen.getByTestId('activity-feed-row-system')).toHaveTextContent('System(hidden-reaper)');
});
