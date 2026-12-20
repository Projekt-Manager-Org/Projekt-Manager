/**
 * AssignedWorkerEditor — inline worker-chip editor on the project
 * detail page (ui/project-detail.md §8.15.3).
 *
 * The add control offers active workers only (#603). Callers without
 * `project:update` get no add or remove control (AC-121). A failed
 * mutation reverts the optimistic chip set (AC-754).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ApiResult } from '@/api/client';
import type { Project, User } from '@/domain/types';

type ProjectUpdateResult = ApiResult<Project>;
type UserListResult = ApiResult<{ users: User[]; total: number }>;

type ProjectUpdatePatch = {
  title?: string;
  customerId?: string;
  assignedWorkerIds?: string[];
  estimatedValue?: number | null;
  notes?: string | null;
};

const updateMock = vi.fn<(id: string, data: ProjectUpdatePatch) => Promise<ProjectUpdateResult>>();
const userListMock =
  vi.fn<(params?: { offset?: number; limit?: number }) => Promise<UserListResult>>();

vi.mock('@/api/client', async (importActual) => {
  const actual = (await importActual()) as Record<string, unknown>;
  return {
    ...actual,
    projectApi: {
      list: vi.fn().mockResolvedValue({ ok: true, data: { data: [], total: 0 } }),
      get: vi.fn(),
      update: (...args: unknown[]) => updateMock(...(args as Parameters<typeof updateMock>)),
      create: vi.fn(),
      updateDates: vi.fn(),
      delete: vi.fn(),
      transitionForward: vi.fn(),
      transitionBackward: vi.fn(),
    },
    userApi: {
      list: (...args: unknown[]) => userListMock(...(args as Parameters<typeof userListMock>)),
    },
    customerApi: { list: vi.fn(), get: vi.fn() },
    authApi: {
      login: vi.fn(),
      logout: vi.fn(),
      me: vi.fn().mockResolvedValue({ ok: false }),
    },
  };
});

const { AssignedWorkerEditor } = await import('@/ui/detail/AssignedWorkerEditor');
const { useAuthStore } = await import('@/state/authStore');
const { useProjectStore } = await import('@/state/projectStore');

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 'p-42',
    number: 'P-042',
    title: 'Dachsanierung',
    status: 'geplant',
    statusChangedAt: '2026-04-01T00:00:00Z',
    plannedStart: null,
    plannedEnd: null,
    customerId: 'c-1',
    customer: null,
    siteAddress: null,
    assignedWorkers: [
      { userId: 'u-w1', displayName: 'Anna Arbeiter' },
      { userId: 'u-w2', displayName: 'Bernd Bauer' },
    ],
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
      id: 'u-owner',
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

function ok<T>(data: T): ApiResult<T> {
  return { ok: true, data };
}

beforeEach(() => {
  updateMock.mockReset();
  userListMock.mockReset();
  userListMock.mockResolvedValue(
    ok({
      users: [
        {
          id: 'u-w1',
          username: 'anna',
          displayName: 'Anna Arbeiter',
          roles: ['worker'],
          active: true,
        } as User,
        {
          id: 'u-w2',
          username: 'bernd',
          displayName: 'Bernd Bauer',
          roles: ['worker'],
          active: true,
        } as User,
        {
          id: 'u-w3',
          username: 'carla',
          displayName: 'Carla Chef',
          roles: ['worker'],
          active: true,
        } as User,
      ],
      total: 3,
    }),
  );
  useProjectStore.setState({
    projects: [makeProject()],
    mutationInFlight: {},
    mutationError: null,
  });
});

describe('AssignedWorkerEditor — offers active workers only (#603)', () => {
  it('omits deactivated workers and users without the worker role', async () => {
    setAuthUser(['owner']);
    userListMock.mockResolvedValue(
      ok({
        users: [
          {
            id: 'u-w3',
            username: 'carla',
            displayName: 'Carla Chef',
            roles: ['worker'],
            active: true,
          } as User,
          {
            id: 'u-w4',
            username: 'dirk',
            displayName: 'Dirk Draußen',
            roles: ['worker'],
            active: false,
          } as User,
          {
            id: 'u-o1',
            username: 'olga',
            displayName: 'Olga Office',
            roles: ['office'],
            active: true,
          } as User,
        ],
        total: 3,
      }),
    );

    render(<AssignedWorkerEditor projectId="p-42" />);
    await userEvent.click(await screen.findByTestId('worker-editor-add'));

    expect(await screen.findByTestId('worker-editor-option-u-w3')).toBeInTheDocument();
    expect(screen.queryByTestId('worker-editor-option-u-w4')).not.toBeInTheDocument();
    expect(screen.queryByTestId('worker-editor-option-u-o1')).not.toBeInTheDocument();
  });
});

// The update replaces the stored set, so a list missing a worker unassigns
// them. That the server stores it is projects-crud.test.ts.
describe('AssignedWorkerEditor — a change sends the full new set (AC-481)', () => {
  it.each([
    {
      change: 'adding keeps the others',
      clicks: ['worker-editor-add', 'worker-editor-option-u-w3'],
      sent: ['u-w1', 'u-w2', 'u-w3'],
    },
    { change: 'removing drops only that one', clicks: ['worker-chip-remove-u-w1'], sent: ['u-w2'] },
  ])('$change', async ({ clicks, sent }) => {
    setAuthUser(['owner']);
    updateMock.mockResolvedValue(ok(makeProject()));
    render(<AssignedWorkerEditor projectId="p-42" />);

    for (const testId of clicks) await userEvent.click(await screen.findByTestId(testId));

    await waitFor(() =>
      expect(updateMock).toHaveBeenCalledExactlyOnceWith('p-42', { assignedWorkerIds: sent }),
    );
  });
});

describe('AC-121: AssignedWorkerEditor — no add or remove control without project:update', () => {
  it('shows a worker neither control', () => {
    // A worker holds project:read but not project:update.
    setAuthUser(['worker']);
    render(<AssignedWorkerEditor projectId="p-42" />);

    expect(screen.queryByTestId('worker-editor-add')).not.toBeInTheDocument();
    expect(screen.queryByTestId(/^worker-chip-remove-/)).not.toBeInTheDocument();
  });
});

describe('AssignedWorkerEditor — optimistic revert on failure (AC-754)', () => {
  it('restores the original chip set when the mutation fails', async () => {
    setAuthUser(['owner']);
    updateMock.mockResolvedValue({
      ok: false,
      error: { code: 'SERVER_ERROR', message: 'Änderung fehlgeschlagen.' },
      category: 'server_error',
      sessionExpired: false,
    });

    const { container } = render(<AssignedWorkerEditor projectId="p-42" />);

    const removeAnna = await screen.findByTestId('worker-chip-remove-u-w1');
    await userEvent.click(removeAnna);

    await waitFor(() => {
      expect(updateMock).toHaveBeenCalled();
    });

    // After the failed mutation settles, the two original chips are back.
    await waitFor(() => {
      expect(within(container).getAllByTestId(/^worker-chip-u-/)).toHaveLength(2);
    });
  });
});
