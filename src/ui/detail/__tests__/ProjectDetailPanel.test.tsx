/**
 * ProjectDetailPanel — what a date edit sends, what a refused one shows, and
 * which activity it lists.
 */

import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import type { Customer, Project } from '@/domain/types';

vi.mock('@/api/client', async (importActual) => {
  const actual = (await importActual()) as Record<string, unknown>;
  return {
    ...actual,
    projectApi: {
      list: vi.fn().mockResolvedValue({ ok: true, data: { data: [], total: 0 } }),
      get: vi.fn(),
      update: vi.fn(),
      updateDates: vi.fn(),
      delete: vi.fn(),
      transitionForward: vi.fn(),
      transitionBackward: vi.fn(),
    },
    customerApi: { list: vi.fn(), get: vi.fn() },
    userApi: { list: vi.fn() },
    authApi: {
      login: vi.fn(),
      logout: vi.fn(),
      me: vi.fn().mockResolvedValue({ ok: false }),
    },
    auditApi: {
      list: vi.fn().mockResolvedValue({ ok: true, data: { data: [], nextCursor: null } }),
    },
  };
});

const { ProjectDetailPanel } = await import('@/ui/detail/ProjectDetailPanel');
const { useAuthStore } = await import('@/state/authStore');
const { useProjectStore } = await import('@/state/projectStore');
const { auditApi, projectApi } = await import('@/api/client');
const updateDates = vi.mocked(projectApi.updateDates);

const CUSTOMER: Customer = {
  id: 'c-1',
  version: 1,
  name: 'Kunde GmbH',
  phone: null,
  email: null,
  address: null,
  ustId: null,
  notes: null,
  createdAt: '2026-03-30T00:00:00Z',
  updatedAt: '2026-03-30T00:00:00Z',
  createdBy: null,
  updatedBy: null,
};

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 'p-42',
    number: 'P-042',
    title: 'Dachsanierung',
    status: 'geplant',
    statusChangedAt: '2026-04-01T00:00:00Z',
    plannedStart: '2026-05-01',
    plannedEnd: '2026-06-01',
    customerId: 'c-1',
    customer: CUSTOMER,
    siteAddress: null,
    assignedWorkers: [],
    estimatedValue: null,
    notes: null,
    deleted: false,
    createdAt: '2026-04-01T00:00:00Z',
    updatedAt: '2026-04-01T00:00:00Z',
    createdBy: null,
    updatedBy: null,
    ...overrides,
  };
}

function setAuthUser(roles: string[]): void {
  useAuthStore.setState({
    authUser: {
      id: 'u-1',
      username: 'owner',
      displayName: 'Owner',
      roles,
      email: null,
      themePreference: 'system',
      pushMuted: false,
    },
    authError: null,
    sessionChecked: true,
  });
}

beforeAll(() => {
  if (!window.matchMedia) {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }),
    });
  }
});

beforeEach(() => {
  updateDates.mockReset().mockResolvedValue({ ok: true, data: makeProject() });
  setAuthUser(['owner']);
  useProjectStore.setState({
    projects: [makeProject()],
    mutationInFlight: {},
    mutationError: null,
  });
});

/** Renders the panel; returns its `onClose` spy. */
function renderPanel(): ReturnType<typeof vi.fn> {
  const onClose = vi.fn();
  render(
    <MemoryRouter>
      <ProjectDetailPanel project={makeProject()} onClose={onClose} />
    </MemoryRouter>,
  );
  return onClose;
}

describe('ProjectDetailPanel — AC-7: a changed date is sent, the other one left alone', () => {
  // `undefined` leaves the stored date as it is; `null` clears it.
  it.each([
    { edit: 'a new start', field: 'start', value: '2026-05-04', sent: ['2026-05-04', undefined] },
    { edit: 'a new end', field: 'end', value: '2026-06-10', sent: [undefined, '2026-06-10'] },
    { edit: 'a cleared end', field: 'end', value: '', sent: [undefined, null] },
    // An end without a start is invalid (AC-482), so it goes too.
    { edit: 'a cleared start', field: 'start', value: '', sent: [null, null] },
  ])('$edit', ({ field, value, sent }) => {
    renderPanel();
    const input = screen.getByTestId(`detail-date-${field}`);

    fireEvent.change(input, { target: { value } });
    fireEvent.blur(input);

    const [plannedStart, plannedEnd] = sent;
    expect(updateDates).toHaveBeenCalledExactlyOnceWith('p-42', { plannedStart, plannedEnd });
  });
});

it.each([
  { field: 'start', value: '2026-05-04', stored: '2026-05-01' },
  { field: 'end', value: '2026-06-10', stored: '2026-06-01' },
])('AC-754: a refused $field date shows the stored one', async ({ field, value, stored }) => {
  updateDates.mockResolvedValue({
    ok: false,
    error: { code: 'SERVER_ERROR', message: 'Fehler' },
    category: 'server_error',
    sessionExpired: false,
  });
  renderPanel();
  const input = screen.getByTestId(`detail-date-${field}`);

  fireEvent.change(input, { target: { value } });
  fireEvent.blur(input);

  expect(updateDates).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(input).toHaveValue(stored));
});

it('AC-631: the panel asks for the activity of its project', async () => {
  vi.mocked(auditApi.list).mockClear();
  renderPanel();
  const project = { ancestorType: 'project', ancestorId: 'p-42' };
  await waitFor(() =>
    expect(auditApi.list).toHaveBeenLastCalledWith(expect.objectContaining(project)),
  );
});
