/** Aktivität view: the switch, the filters and the text of an empty list. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ApiResult, AuthUser } from '@/api/client';
import { STRINGS } from '@/config/strings';
import type { AuditEntry, AuditListParams, AuditListResponse } from '@/domain/audit';
import { auditEntries, auditPage } from '@/test/fixtures/auditEntries';
import { useTimezone } from '@/test/timezone';

const ANNA = '11111111-1111-4111-8111-111111111111';
const list = vi.fn<(params: AuditListParams) => Promise<ApiResult<AuditListResponse>>>();

vi.mock('@/sse/client', () => ({ onSseEvent: () => () => {} }));

vi.mock('@/api/client', async (importActual) => ({
  ...((await importActual()) as Record<string, unknown>),
  auditApi: { list: (params: AuditListParams) => list(params) },
  userApi: {
    list: () =>
      Promise.resolve({ ok: true, data: { users: [{ id: ANNA, displayName: 'Anna Amt' }] } }),
  },
}));

const { useAuthStore } = await import('@/state/authStore');
const { useUserStore } = await import('@/state/userStore');
const { AuditManagement } = await import('@/ui/audit/AuditManagement');

let every: AuditEntry[];
/** Those of the user's notifications. */
let own: AuditEntry[];

beforeEach(() => {
  every = auditEntries(3);
  own = every.slice(1, 2);
  list
    .mockReset()
    .mockImplementation(async (params) => auditPage(params.recipientScope ? own : every, params));
  const user: AuthUser = {
    id: 'u-1',
    username: 'owner',
    displayName: 'Ola Owner',
    roles: ['owner'],
    email: null,
    themePreference: 'system',
    pushMuted: false,
  };
  useAuthStore.setState({ authUser: user, authError: null, sessionChecked: true });
});

afterEach(() => {
  cleanup();
  useAuthStore.setState({ authUser: null, authError: null, sessionChecked: true });
  useUserStore.setState({ users: [] });
});

const showAll = () => screen.getByLabelText<HTMLInputElement>(STRINGS.audit.toggleShowAll);
const shown = () => screen.queryAllByText(/^Kunde \d+$/).map((name) => name.textContent);

it('AC-863: lists every entry while Alles anzeigen is on, otherwise the own notifications', async () => {
  render(<AuditManagement />);
  await waitFor(() => expect(shown()).toEqual(['Kunde 1']));
  expect(showAll()).not.toBeChecked();

  fireEvent.click(showAll());
  await waitFor(() => expect(shown()).toEqual(['Kunde 0', 'Kunde 1', 'Kunde 2']));
  expect(showAll()).toBeChecked();

  fireEvent.click(showAll());
  await waitFor(() => expect(shown()).toEqual(['Kunde 1']));
  expect(showAll()).not.toBeChecked();
});

/** Says whose entries these are, and how to see the others. */
const OWN_ONLY = /Benachrichtigungen für Sie.*Alles anzeigen/;

it('AC-662: an empty list says so, and that it is the own notifications while Alles anzeigen is off', async () => {
  every = own = [];
  render(<AuditManagement />);
  expect(await screen.findByText(OWN_ONLY)).toBeInTheDocument();
  expect(screen.queryByText(STRINGS.audit.emptyState)).not.toBeInTheDocument();

  // Many changes never notify anyone, so a filter does not change that (#1481).
  fireEvent.change(screen.getByLabelText(STRINGS.audit.filterEntityType), {
    target: { value: 'customer' },
  });
  await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  expect(await screen.findByText(OWN_ONLY)).toBeInTheDocument();

  fireEvent.click(showAll());
  expect(await screen.findByText(STRINGS.audit.emptyState)).toBeInTheDocument();
  expect(screen.queryByText(OWN_ONLY)).not.toBeInTheDocument();
});

describe('AC-629: the filters', () => {
  useTimezone('Europe/Berlin');

  const { filterEntityType, filterEntityLabel, filterActor, filterAction, filterFrom, filterTo } =
    STRINGS.audit;
  /** What the user enters, and what the server is asked for: both days whole. */
  const FILTERS: [label: string, entered: string, asked: AuditListParams][] = [
    [filterEntityType, 'invoice', { entityType: 'invoice' }],
    [filterEntityLabel, 'Hub', { entityLabelQuery: 'Hub' }],
    [filterActor, ANNA, { actorId: ANNA }],
    [filterAction, 'invoice:issue', { action: 'invoice:issue' }],
    [filterFrom, '2026-04-20', { from: '2026-04-19T22:00:00.000Z' }],
    [filterTo, '2026-04-21', { to: '2026-04-21T21:59:59.999Z' }],
  ];

  const enter = (label: string, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  /** The filters of the last request. */
  const asked = () => {
    const { offset: _offset, limit: _limit, ...filters } = list.mock.lastCall![0];
    return filters;
  };

  async function open(): Promise<void> {
    render(<AuditManagement />);
    fireEvent.click(showAll());
    await screen.findByRole('option', { name: 'Anna Amt' });
    await waitFor(() => expect(asked()).toEqual({}));
  }

  it.each(FILTERS)('%s alone', async (label, entered, expected) => {
    await open();
    enter(label, entered);
    await waitFor(() => expect(asked()).toEqual(expected));
  });

  it('all of them together, also on the own notifications, until Filter aufheben', async () => {
    await open();
    for (const [label, entered] of FILTERS) enter(label, entered);
    const all = Object.assign({}, ...FILTERS.map(([, , expected]) => expected)) as AuditListParams;
    await waitFor(() => expect(asked()).toEqual(all));
    fireEvent.click(showAll());
    await waitFor(() => expect(asked()).toEqual({ ...all, recipientScope: true }));

    fireEvent.click(screen.getByRole('button', { name: STRINGS.ui.clearFilter }));
    await waitFor(() => expect(asked()).toEqual({ recipientScope: true }));
  });

  it('a slower answer to the previous filters does not replace the list', async () => {
    await open();
    let answer!: () => void;
    const late = new Promise<void>((resolve) => (answer = resolve));
    list.mockImplementationOnce(async () => {
      await late;
      return auditPage(every);
    });
    enter(filterEntityLabel, 'Kunde');
    list.mockImplementationOnce(async () => auditPage(every.slice(2)));
    enter(filterEntityLabel, 'Kunde 2');
    await waitFor(() => expect(shown()).toEqual(['Kunde 2']));

    await act(async () => answer());

    expect(shown()).toEqual(['Kunde 2']);
  });
});
