/**
 * Component tests for ProjectManagement covering:
 *
 *   - Number preflight: blur triggers the lookup and the indicator
 *     switches to "taken" when a match is found, or "available" when
 *     not.
 *   - Editing the number after the verdict clears the indicator until
 *     the next blur.
 *   - The preflight does NOT block submission (server is authoritative).
 *   - An idempotency conflict closes the create form and shows the
 *     refreshed list with the message (AC-762).
 *   - The create form is locked while its create is in flight (AC-757).
 *   - `Endgültig löschen` asks for confirmation naming the project and
 *     warning that its data is lost for good; only a confirmed dialog
 *     purges (AC-505).
 *   - A failed list load shows its message until a refetch succeeds; an action
 *     error goes on cancel and on mount, not on a refetch (#1134).
 *
 * API client is stubbed; real stores run.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ReactElement } from 'react';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import type { ApiResult } from '@/api/client';
import type { Customer, Project } from '@/domain/types';
import { STRINGS } from '@/config/strings';
import { deferred, expectDialogLocked } from '@/test/dialogInFlight';

type ProjectListResult = ApiResult<{ data: Project[]; total: number }>;
type CustomerListResult = ApiResult<{ customers: Customer[]; total: number }>;

const projectListMock = vi.fn<() => Promise<ProjectListResult>>();
const customerListMock = vi.fn<() => Promise<CustomerListResult>>();
const projectCreateMock = vi.fn<() => Promise<ApiResult<Project>>>();
const projectPurgeMock = vi.fn<(id: string) => Promise<ApiResult<null>>>();

vi.mock('@/api/client', () => ({
  projectApi: {
    list: (...args: unknown[]) => projectListMock(...(args as Parameters<typeof projectListMock>)),
    create: (...args: unknown[]) =>
      projectCreateMock(...(args as Parameters<typeof projectCreateMock>)),
    delete: vi.fn(),
    purge: (...args: unknown[]) =>
      projectPurgeMock(...(args as Parameters<typeof projectPurgeMock>)),
    update: vi.fn(),
    updateDates: vi.fn(),
    transitionForward: vi.fn(),
    transitionBackward: vi.fn(),
  },
  customerApi: {
    list: (...args: unknown[]) =>
      customerListMock(...(args as Parameters<typeof customerListMock>)),
    create: vi.fn(),
    delete: vi.fn(),
    update: vi.fn(),
    get: vi.fn(),
  },
  authApi: {
    me: vi.fn().mockResolvedValue({ ok: false }),
    login: vi.fn(),
    logout: vi.fn(),
  },
  userApi: { list: vi.fn() },
}));

const { ProjectManagement } = await import('@/ui/management/ProjectManagement');
const { ConfirmDialog } = await import('@/ui/common/ConfirmDialog');
const { useAuthStore } = await import('@/state/authStore');
const { useProjectManagementStore } = await import('@/state/projectManagementStore');

function ok<T>(data: T): ApiResult<T> {
  return { ok: true, data };
}

function mockProject(overrides: Partial<Project>): Project {
  return {
    id: 'p-1',
    number: 'P-1',
    title: 't',
    status: 'anfrage',
    statusChangedAt: '2026-04-01T00:00:00Z',
    plannedStart: null,
    plannedEnd: null,
    createdAt: '2026-04-01T00:00:00Z',
    updatedAt: '2026-04-01T00:00:00Z',
    customerId: 'c-1',
    customer: null,
    assignedWorkers: [],
    estimatedValue: null,
    notes: null,
    deleted: false,
    createdBy: null,
    updatedBy: null,
    ...overrides,
  } as Project;
}

beforeEach(() => {
  projectListMock.mockReset();
  customerListMock.mockReset();
  projectCreateMock.mockReset();
  projectPurgeMock.mockReset();
  // Never settles: the test asserts the dispatch, not the store's follow-up.
  projectPurgeMock.mockReturnValue(new Promise(() => {}));
  projectListMock.mockResolvedValue(ok({ data: [], total: 0 }));
  customerListMock.mockResolvedValue(ok({ customers: [], total: 0 }));
  useAuthStore.setState({
    authUser: {
      id: 'u-1',
      username: 'owner',
      displayName: 'Owner',
      roles: ['owner'],
      email: null,
      themePreference: 'system',
      pushMuted: false,
    },
    authError: null,
    sessionChecked: true,
  });
  useProjectManagementStore.setState({
    projects: [],
    customers: [],
    loading: false,
    loadError: null,
    error: null,
    showArchived: false,
    assignedWorkerIds: [],
    includeUnassigned: false,
    search: '',
    sortBy: null,
    sortDir: 'asc',
  });
});

function renderWithRouter(ui: ReactElement): ReturnType<typeof render> {
  return render(<MemoryRouter>{ui}</MemoryRouter>);
}

describe('ProjectManagement — assigned workers column', () => {
  it('renders comma-separated worker names when assigned, em-dash when empty', async () => {
    projectListMock.mockResolvedValue(
      ok({
        data: [
          mockProject({
            id: 'p-with',
            number: 'P-001',
            assignedWorkers: [
              { userId: 'u-w1', displayName: 'Anna Arbeiter' },
              { userId: 'u-w2', displayName: 'Bernd Bauer' },
            ],
          }),
          mockProject({ id: 'p-without', number: 'P-002', assignedWorkers: [] }),
        ],
        total: 2,
      }),
    );

    renderWithRouter(<ProjectManagement />);

    // Wait for the rows to land — the store fetches on mount.
    await screen.findByText('P-001');

    const rowWithWorkers = screen.getByText('P-001').closest('tr')!;
    expect(rowWithWorkers.textContent).toContain('Anna Arbeiter, Bernd Bauer');

    const rowWithoutWorkers = screen.getByText('P-002').closest('tr')!;
    // Customer column also renders '—' for the null customer in mockProject;
    // assert via the column-labelled cell to avoid a false positive on the
    // customer cell.
    const workersCell = rowWithoutWorkers.querySelector('td[data-label="Mitarbeiter"]');
    expect(workersCell?.textContent).toBe('—');
  });
});

describe('ProjectManagement — number preflight', () => {
  it('shows "taken" on blur when the number already exists', async () => {
    projectListMock.mockImplementation(async (params?: { search?: string }) => {
      if (params?.search === 'P-99') {
        return ok({ data: [mockProject({ id: 'p-99', number: 'P-99' })], total: 1 });
      }
      return ok({ data: [], total: 0 });
    });

    renderWithRouter(<ProjectManagement />);

    await userEvent.click(screen.getByTestId('project-create-button'));
    const numberInput = screen.getByTestId('project-number-input');
    await userEvent.type(numberInput, 'P-99');
    fireEvent.blur(numberInput);

    const taken = await screen.findByTestId('project-number-taken');
    expect(taken.textContent).toContain('P-99');
    expect(screen.queryByTestId('project-number-available')).not.toBeInTheDocument();
  });

  it('AC-478: shows no verdict on blur when the check fails', async () => {
    renderWithRouter(<ProjectManagement />);
    await userEvent.click(screen.getByTestId('project-create-button'));
    projectListMock.mockResolvedValue({
      ok: false,
      error: { code: 'SERVER_ERROR', message: 'Fehlgeschlagen' },
      category: 'server_error',
      sessionExpired: false,
    });

    const numberInput = screen.getByTestId('project-number-input');
    await userEvent.type(numberInput, 'P-1000');
    fireEvent.blur(numberInput);

    await waitFor(() =>
      expect(projectListMock).toHaveBeenCalledWith(expect.objectContaining({ search: 'P-1000' })),
    );
    // Let the failed check settle before asserting the absence.
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByTestId('project-number-available')).not.toBeInTheDocument();
    expect(screen.queryByTestId('project-number-taken')).not.toBeInTheDocument();
  });

  it('shows "available" on blur when the number is free', async () => {
    renderWithRouter(<ProjectManagement />);

    await userEvent.click(screen.getByTestId('project-create-button'));
    const numberInput = screen.getByTestId('project-number-input');
    await userEvent.type(numberInput, 'P-1000');
    fireEvent.blur(numberInput);

    await screen.findByTestId('project-number-available');
    expect(screen.queryByTestId('project-number-taken')).not.toBeInTheDocument();
  });

  it('clears the indicator when the number changes after blur', async () => {
    projectListMock.mockImplementation(async (params?: { search?: string }) => {
      if (params?.search === 'P-99') {
        return ok({ data: [mockProject({ id: 'p-99', number: 'P-99' })], total: 1 });
      }
      return ok({ data: [], total: 0 });
    });

    renderWithRouter(<ProjectManagement />);

    await userEvent.click(screen.getByTestId('project-create-button'));
    const numberInput = screen.getByTestId('project-number-input');
    await userEvent.type(numberInput, 'P-99');
    fireEvent.blur(numberInput);
    await screen.findByTestId('project-number-taken');

    // Any edit after blur clears the verdict until next blur.
    await userEvent.type(numberInput, 'X');
    await waitFor(() => {
      expect(screen.queryByTestId('project-number-taken')).not.toBeInTheDocument();
    });
    expect(screen.queryByTestId('project-number-available')).not.toBeInTheDocument();
  });

  it('ignores a stale preflight response when a newer blur supersedes it', async () => {
    // Two pending promises, resolved out of order. The first blur
    // queries 'P-99' (would show 'taken'); the second blur queries
    // 'P-FREE' (would show 'available'). If the monotonic guard works
    // only the second result is committed, even though the first
    // resolves last.
    const deferredTaken = withDeferred<{ data: Project[]; total: number }>();
    const deferredFree = withDeferred<{ data: Project[]; total: number }>();

    projectListMock.mockImplementation((params?: { search?: string }) => {
      if (params?.search === 'P-99') return deferredTaken.promise.then(ok);
      if (params?.search === 'P-FREE') return deferredFree.promise.then(ok);
      return Promise.resolve(ok({ data: [], total: 0 }));
    });

    renderWithRouter(<ProjectManagement />);
    await userEvent.click(screen.getByTestId('project-create-button'));
    const numberInput = screen.getByTestId('project-number-input');

    await userEvent.type(numberInput, 'P-99');
    fireEvent.blur(numberInput);
    // Both API calls are now in flight (or at least, the first one is);
    // trigger the second blur after changing the value.
    await userEvent.clear(numberInput);
    await userEvent.type(numberInput, 'P-FREE');
    fireEvent.blur(numberInput);

    // Resolve out of order: the newer (P-FREE) first, then the stale
    // (P-99). The stale result must NOT overwrite the 'available'
    // verdict.
    deferredFree.resolve({ data: [], total: 0 });
    await screen.findByTestId('project-number-available');

    deferredTaken.resolve({
      data: [mockProject({ id: 'p-99', number: 'P-99' })],
      total: 1,
    });

    // Give the stale resolver time to (incorrectly) commit.
    await new Promise((r) => setTimeout(r, 30));

    expect(screen.queryByTestId('project-number-taken')).not.toBeInTheDocument();
    expect(screen.getByTestId('project-number-available')).toBeInTheDocument();
  });
});

describe('ProjectManagement — sortable headers (AC-494)', () => {
  it('clicking a header refetches with that column ascending', async () => {
    renderWithRouter(<ProjectManagement />);

    // Mount: one fetch with no sort params.
    await waitFor(() => expect(projectListMock).toHaveBeenCalled());
    projectListMock.mockClear();
    projectListMock.mockResolvedValue(ok({ data: [], total: 0 }));

    await userEvent.click(screen.getByTestId('project-sort-title'));

    await waitFor(() => expect(projectListMock).toHaveBeenCalledTimes(1));
    expect(projectListMock).toHaveBeenCalledWith({ sortBy: 'title', sortDir: 'asc' });
  });

  it('second click on the active header flips direction to descending', async () => {
    renderWithRouter(<ProjectManagement />);

    await waitFor(() => expect(projectListMock).toHaveBeenCalled());
    projectListMock.mockClear();
    projectListMock.mockResolvedValue(ok({ data: [], total: 0 }));

    await userEvent.click(screen.getByTestId('project-sort-title'));
    await waitFor(() => expect(projectListMock).toHaveBeenCalledTimes(1));

    await userEvent.click(screen.getByTestId('project-sort-title'));
    await waitFor(() => expect(projectListMock).toHaveBeenCalledTimes(2));
    expect(projectListMock).toHaveBeenLastCalledWith({ sortBy: 'title', sortDir: 'desc' });
  });

  it('status header sorts by workflow ordinal under the hood (sends sortBy=status)', async () => {
    renderWithRouter(<ProjectManagement />);

    await waitFor(() => expect(projectListMock).toHaveBeenCalled());
    projectListMock.mockClear();
    projectListMock.mockResolvedValue(ok({ data: [], total: 0 }));

    await userEvent.click(screen.getByTestId('project-sort-status'));
    await waitFor(() => expect(projectListMock).toHaveBeenCalledTimes(1));
    expect(projectListMock).toHaveBeenCalledWith({ sortBy: 'status', sortDir: 'asc' });
  });

  it('clicking a different header after a DESC sort resets to ASC on the new column', async () => {
    renderWithRouter(<ProjectManagement />);

    await waitFor(() => expect(projectListMock).toHaveBeenCalled());
    projectListMock.mockClear();
    projectListMock.mockResolvedValue(ok({ data: [], total: 0 }));

    // Title ASC → Title DESC.
    await userEvent.click(screen.getByTestId('project-sort-title'));
    await userEvent.click(screen.getByTestId('project-sort-title'));
    await waitFor(() => expect(projectListMock).toHaveBeenCalledTimes(2));

    // Switch column — must come back as ASC.
    await userEvent.click(screen.getByTestId('project-sort-customer'));
    await waitFor(() => expect(projectListMock).toHaveBeenCalledTimes(3));
    expect(projectListMock).toHaveBeenLastCalledWith({ sortBy: 'customer', sortDir: 'asc' });
  });
});

function withDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('ProjectManagement — dates column (AC-468)', () => {
  it('renders planned dates as DD.MM.YYYY, shortening a same-year start', async () => {
    projectListMock.mockResolvedValue(
      ok({
        data: [
          mockProject({
            number: 'P-001',
            plannedStart: '2026-04-14',
            plannedEnd: '2026-05-02',
          }),
        ],
        total: 1,
      }),
    );

    renderWithRouter(<ProjectManagement />);
    await screen.findByText('P-001');

    const datesCell = screen
      .getByText('P-001')
      .closest('tr')!
      .querySelector('td[data-label="Termine"]');
    expect(datesCell?.textContent).toBe('14.04. – 02.05.2026');
  });
});

describe('ProjectManagement — idempotency conflict (AC-762)', () => {
  it('AC-762: closes the create form and shows the refreshed list with the message', async () => {
    const message = 'Diese Anfrage-ID wurde bereits mit abweichenden Daten verwendet.';
    projectCreateMock.mockResolvedValueOnce({
      ok: false,
      error: { code: 'IDEMPOTENCY_CONFLICT', message },
      category: 'server_error',
      sessionExpired: false,
    });
    customerListMock.mockResolvedValue(
      ok({ customers: [{ id: 'c-1', name: 'Kunde Eins' } as Customer], total: 1 }),
    );

    renderWithRouter(<ProjectManagement />);
    await userEvent.click(screen.getByTestId('project-create-button'));
    await userEvent.type(screen.getByTestId('project-number-input'), 'P-7');
    await userEvent.type(screen.getByTestId('project-title-input'), 'Dach');
    await userEvent.click(
      within(screen.getByTestId('project-customer-select')).getByRole('textbox'),
    );
    await userEvent.click(await screen.findByText('Kunde Eins'));

    // The list stays empty until the refresh after the conflict delivers the stored row.
    projectListMock.mockResolvedValue(
      ok({ data: [mockProject({ id: 'p-7', number: 'P-7', title: 'Bestand' })], total: 1 }),
    );
    await userEvent.click(screen.getByTestId('project-submit'));

    await waitFor(() => {
      expect(screen.queryByTestId('project-submit')).not.toBeInTheDocument();
    });
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(await screen.findByText('Bestand')).toBeInTheDocument();
  });
});

describe('AC-757: ProjectManagement — the create form is locked while its create is in flight', () => {
  it('locks the create form', async () => {
    const create = deferred<ApiResult<Project>>();
    projectCreateMock.mockReturnValue(create.promise);
    customerListMock.mockResolvedValue(
      ok({ customers: [{ id: 'c-1', name: 'Kunde Eins' } as Customer], total: 1 }),
    );

    renderWithRouter(<ProjectManagement />);
    await userEvent.click(screen.getByTestId('project-create-button'));
    await userEvent.type(screen.getByTestId('project-number-input'), 'P-7');
    await userEvent.type(screen.getByTestId('project-title-input'), 'Dach');
    await userEvent.click(
      within(screen.getByTestId('project-customer-select')).getByRole('textbox'),
    );
    await userEvent.click(await screen.findByText('Kunde Eins'));
    await userEvent.click(screen.getByTestId('project-submit'));
    await waitFor(() => expect(projectCreateMock).toHaveBeenCalledTimes(1));

    await expectDialogLocked(screen.getByTestId('project-submit').closest('form')!);

    await act(async () => create.resolve(ok(mockProject({ id: 'p-7', number: 'P-7' }))));
  });
});

describe('ProjectManagement — list load failure (#1134)', () => {
  it('shows a failed list load until a refetch succeeds', async () => {
    projectListMock.mockResolvedValueOnce({
      ok: false,
      error: { code: 'SERVER_ERROR', message: 'Liste nicht geladen' },
      category: 'server_error',
      sessionExpired: false,
    });
    renderWithRouter(<ProjectManagement />);
    expect(await screen.findByText('Liste nicht geladen')).toBeInTheDocument();

    await act(() => useProjectManagementStore.getState().fetchProjects());

    expect(screen.queryByText('Liste nicht geladen')).not.toBeInTheDocument();
  });
});

describe('ProjectManagement — action error dismissal (#1134)', () => {
  it('drops an action error left from another view when the list mounts', async () => {
    useProjectManagementStore.setState({ error: 'Archivieren fehlgeschlagen' });
    renderWithRouter(<ProjectManagement />);

    await screen.findByTestId('project-table');
    expect(screen.queryByText('Archivieren fehlgeschlagen')).not.toBeInTheDocument();
  });

  it('drops a failed create when the user cancels the form', async () => {
    renderWithRouter(<ProjectManagement />);
    await userEvent.click(screen.getByTestId('project-create-button'));
    act(() => useProjectManagementStore.setState({ error: 'Nummer ungültig' }));

    await userEvent.click(screen.getByRole('button', { name: STRINGS.ui.cancel }));

    expect(screen.queryByTestId('project-submit')).not.toBeInTheDocument();
    expect(screen.queryByText('Nummer ungültig')).not.toBeInTheDocument();
  });
});

describe('ProjectManagement — permanent delete (AC-505)', () => {
  it('AC-505: asks for confirmation naming the project and warning its data is lost for good', async () => {
    projectListMock.mockResolvedValue(
      ok({
        data: [mockProject({ id: 'p-9', number: 'P-009', title: 'Altbau', deleted: true })],
        total: 1,
      }),
    );
    useProjectManagementStore.setState({ showArchived: true });
    renderWithRouter(
      <>
        <ProjectManagement />
        <ConfirmDialog />
      </>,
    );
    const purge = await screen.findByTestId('project-purge-button');

    await userEvent.click(purge);
    // The message itself carries the warning — a dialog title or the
    // button label alone would not. German for "data … lost for good".
    const message = screen.getByRole('dialog').getAttribute('aria-describedby');
    const text = document.getElementById(message!)!.textContent;
    expect(text).toContain('P-009');
    expect(text).toContain('Altbau');
    expect(text).toMatch(/endgültig/i);
    expect(text).toMatch(/Daten/);
    expect(text).toMatch(/verloren/);
    expect(projectPurgeMock).not.toHaveBeenCalled();

    await userEvent.click(screen.getByTestId('confirm-cancel'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(projectPurgeMock).not.toHaveBeenCalled();

    await userEvent.click(purge);
    await userEvent.click(screen.getByTestId('confirm-ok'));
    expect(projectPurgeMock).toHaveBeenCalledExactlyOnceWith('p-9');
  });
});
