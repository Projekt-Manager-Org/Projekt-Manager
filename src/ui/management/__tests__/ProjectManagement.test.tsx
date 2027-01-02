/**
 * Component tests for ProjectManagement covering:
 *
 *   - A retry from the same create form sends the same id (ARCHITECTURE.md).
 *   - An idempotency conflict closes the create form and shows the
 *     refreshed list with the message (AC-762).
 *   - The create form is locked while its create is in flight (AC-757).
 *   - With archived projects shown, each archived row is marked as
 *     archived and no active one is (AC-817).
 *   - `Archivieren` asks for confirmation naming the project; only a
 *     confirmed dialog archives (AC-814).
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
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import type { ApiResult } from '@/api/client';
import type { Customer, Project } from '@/domain/types';
import type { Worker } from '@/state/projectManagementStore';
import { STRINGS } from '@/config/strings';
import { deferred, expectDialogLocked } from '@/test/dialogInFlight';

type ProjectListResult = ApiResult<{ data: Project[]; total: number }>;
type CustomerListResult = ApiResult<{ customers: Customer[]; total: number }>;

const projectListMock = vi.fn<() => Promise<ProjectListResult>>();
const customerListMock = vi.fn<() => Promise<CustomerListResult>>();
const workerListMock = vi.fn<() => Promise<ApiResult<{ data: Worker[] }>>>();
const projectCreateMock = vi.fn<() => Promise<ApiResult<Project>>>();
const projectDeleteMock = vi.fn<(id: string) => Promise<ApiResult<null>>>();
const projectPurgeMock = vi.fn<(id: string) => Promise<ApiResult<null>>>();

vi.mock('@/api/client', () => ({
  projectApi: {
    list: (...args: unknown[]) => projectListMock(...(args as Parameters<typeof projectListMock>)),
    create: (...args: unknown[]) =>
      projectCreateMock(...(args as Parameters<typeof projectCreateMock>)),
    delete: (...args: unknown[]) =>
      projectDeleteMock(...(args as Parameters<typeof projectDeleteMock>)),
    nextNumber: async () => ok({ number: 'P-7' }),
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
  workerApi: { list: () => workerListMock() },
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
  workerListMock.mockReset();
  projectCreateMock.mockReset();
  projectDeleteMock.mockReset();
  projectPurgeMock.mockReset();
  // Never settle: the tests assert the dispatch, not the store's follow-up.
  projectDeleteMock.mockReturnValue(new Promise(() => {}));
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
    workers: [],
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

/** Renders the list and fills the create form with a valid project. */
async function openFilledCreateForm(): Promise<void> {
  customerListMock.mockResolvedValue(
    ok({ customers: [{ id: 'c-1', name: 'Kunde Eins' } as Customer], total: 1 }),
  );
  renderWithRouter(<ProjectManagement />);
  await userEvent.click(screen.getByTestId('project-create-button'));
  await waitFor(() => expect(screen.getByTestId('project-number-input')).toHaveValue('P-7'));
  await userEvent.type(screen.getByTestId('project-title-input'), 'Dach');
  await userEvent.click(
    within(screen.getByTestId('project-customer-select')).getByRole('combobox'),
  );
  await userEvent.click(await screen.findByText('Kunde Eins'));
}

describe('ProjectManagement — create form id', () => {
  // ARCHITECTURE.md: a create form holds its id for its lifetime.
  it('a retry from the same form sends the same id', async () => {
    projectCreateMock
      .mockResolvedValueOnce({
        ok: false,
        error: { code: 'NETWORK_ERROR', message: 'Netzwerkfehler' },
        category: 'network',
        sessionExpired: false,
      })
      .mockResolvedValueOnce(ok(mockProject({ id: 'p-7', number: 'P-7' })));
    await openFilledCreateForm();
    const submit = screen.getByTestId('project-submit');

    await userEvent.click(submit);
    await waitFor(() => expect(projectCreateMock).toHaveBeenCalledTimes(1));
    await userEvent.click(submit);
    await waitFor(() => expect(projectCreateMock).toHaveBeenCalledTimes(2));

    const [[first], [second]] = projectCreateMock.mock.calls as unknown as Array<[{ id?: string }]>;
    expect(first.id).toBeTruthy();
    expect(second.id).toBe(first.id);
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

    await openFilledCreateForm();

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

    await openFilledCreateForm();
    await userEvent.click(screen.getByTestId('project-submit'));
    await waitFor(() => expect(projectCreateMock).toHaveBeenCalledTimes(1));

    await expectDialogLocked(screen.getByTestId('project-submit').closest('form')!);

    await act(async () => create.resolve(ok(mockProject({ id: 'p-7', number: 'P-7' }))));
  });
});

describe('ProjectManagement — customer field of the create form', () => {
  it('Enter does not create the project (#1456)', async () => {
    await openFilledCreateForm();

    await userEvent.type(
      within(screen.getByTestId('project-customer-select')).getByRole('combobox'),
      '{Enter}',
    );

    expect(projectCreateMock).not.toHaveBeenCalled();
  });
});

it('AC-870: the create form offers every customer, one created since it was last open included (#1497)', async () => {
  const stored = (...names: string[]) =>
    customerListMock.mockResolvedValue(
      ok({ customers: names.map((name) => ({ id: name, name }) as Customer), total: names.length }),
    );
  const openForm = async () => {
    await userEvent.click(screen.getByTestId('project-create-button'));
    await userEvent.click(
      within(screen.getByTestId('project-customer-select')).getByRole('combobox'),
    );
  };
  stored('Alte Firma');
  renderWithRouter(<ProjectManagement />);
  await openForm();
  await screen.findByText('Alte Firma');
  await userEvent.click(screen.getByRole('button', { name: STRINGS.ui.cancel }));

  stored('Alte Firma', 'Neue Firma');
  await openForm();

  expect(await screen.findByText('Neue Firma')).toBeInTheDocument();
  expect(screen.getByText('Alte Firma')).toBeInTheDocument();
});

it('the worker filter offers a worker created since it was last opened (#1670)', async () => {
  const stored = (...names: string[]) =>
    workerListMock.mockResolvedValue(
      ok({ data: names.map((name) => ({ userId: name, displayName: name })) }),
    );
  const toggleFilter = () => userEvent.click(screen.getByTestId('worker-filter-toggle'));
  stored('Anna');
  renderWithRouter(<ProjectManagement />);
  await toggleFilter();
  await screen.findByText('Anna');
  await toggleFilter();

  stored('Anna', 'Ben');
  await toggleFilter();

  expect(await screen.findByText('Ben')).toBeInTheDocument();
  expect(screen.getByText('Anna')).toBeInTheDocument();
});

describe('ProjectManagement — open customer list of the create form', () => {
  it('Escape closes the list and keeps the form with its input (AC-856, #1457)', async () => {
    await openFilledCreateForm();
    await userEvent.click(
      within(screen.getByTestId('project-customer-select')).getByRole('combobox'),
    );
    expect(screen.getByTestId('project-customer-options')).toBeInTheDocument();

    await userEvent.keyboard('{Escape}');

    expect(screen.queryByTestId('project-customer-options')).not.toBeInTheDocument();
    expect(screen.getByTestId('project-title-input')).toHaveValue('Dach');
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

describe('ProjectManagement — archived projects in the list (AC-817)', () => {
  it('AC-817: marks each archived project as archived, and no active one', async () => {
    projectListMock.mockResolvedValue(
      ok({
        data: [
          mockProject({ id: 'p-1', number: 'P-001', deleted: true }),
          mockProject({ id: 'p-2', number: 'P-002' }),
          mockProject({ id: 'p-3', number: 'P-003', deleted: true }),
        ],
        total: 3,
      }),
    );
    useProjectManagementStore.setState({ showArchived: true });
    renderWithRouter(<ProjectManagement />);
    await screen.findByText('P-001');

    const marked = (number: string) =>
      within(screen.getByText(number).closest('tr')!).queryByText(
        STRINGS.projects.archivedBadge,
      ) !== null;
    expect(['P-001', 'P-002', 'P-003'].map(marked)).toEqual([true, false, true]);
  });
});

describe('ProjectManagement — archive (AC-814)', () => {
  it('AC-814: asks for confirmation naming the project and archives only once confirmed', async () => {
    projectListMock.mockResolvedValue(
      ok({ data: [mockProject({ id: 'p-9', number: 'P-009', title: 'Altbau' })], total: 1 }),
    );
    renderWithRouter(
      <>
        <ProjectManagement />
        <ConfirmDialog />
      </>,
    );
    const archive = await screen.findByTestId('project-archive-button');

    await userEvent.click(archive);
    const message = screen.getByRole('dialog').getAttribute('aria-describedby');
    const text = document.getElementById(message!)!.textContent;
    expect(text).toContain('P-009');
    expect(text).toContain('Altbau');
    expect(projectDeleteMock).not.toHaveBeenCalled();

    await userEvent.click(screen.getByTestId('confirm-cancel'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(projectDeleteMock).not.toHaveBeenCalled();

    await userEvent.click(archive);
    await userEvent.click(screen.getByTestId('confirm-ok'));
    expect(projectDeleteMock).toHaveBeenCalledExactlyOnceWith('p-9');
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
