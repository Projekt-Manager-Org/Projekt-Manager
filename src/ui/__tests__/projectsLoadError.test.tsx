/**
 * A project list that cannot be loaded (AC-839), on the three views that
 * read it: the board, the calendar and `Meine Projekte`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ReactElement } from 'react';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import type { Project } from '@/domain/types';

const listMock = vi.fn();

vi.mock('@/api/client', async (importActual) => ({
  ...((await importActual()) as Record<string, unknown>),
  projectApi: { list: () => listMock() },
}));

const { KanbanBoard } = await import('@/ui/kanban/KanbanBoard');
const { CalendarView } = await import('@/ui/calendar/CalendarView');
const { MyProjectsView } = await import('@/ui/myprojects/MyProjectsView');
const { useAuthStore } = await import('@/state/authStore');
const { useProjectStore } = await import('@/state/projectStore');

const ME = { userId: 'u-me', displayName: 'Ich' };

const PROJECT: Project = {
  id: 'p-1',
  number: 'P-1',
  title: 'Fassade Müller',
  status: 'geplant',
  statusChangedAt: '2026-11-01T00:00:00Z',
  plannedStart: '2026-11-19',
  plannedEnd: '2026-11-21',
  customerId: 'c-1',
  customer: null,
  siteAddress: null,
  assignedWorkers: [ME],
  estimatedValue: null,
  notes: null,
  deleted: false,
  createdAt: '2026-11-01T00:00:00Z',
  updatedAt: '2026-11-01T00:00:00Z',
  createdBy: null,
  updatedBy: null,
};

const LOADED = { ok: true, data: { data: [PROJECT], total: 1 } };
const FAILED = {
  ok: false,
  error: { code: 'SERVER_ERROR', message: 'Ein interner Fehler ist aufgetreten.' },
  category: 'server_error',
  sessionExpired: false,
};

/** Renders the view and lets a load run, as sign-in and live updates do. */
async function renderAndLoad(view: ReactElement): Promise<void> {
  render(<MemoryRouter>{view}</MemoryRouter>);
  await act(() => useProjectStore.getState().fetchProjects());
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 20, 12) });
  listMock.mockReset();
  useProjectStore.setState(useProjectStore.getInitialState(), true);
  useAuthStore.setState({
    authUser: {
      id: ME.userId,
      username: 'worker',
      displayName: ME.displayName,
      roles: ['worker'],
      email: null,
      themePreference: 'system',
      pushMuted: false,
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe.each<[string, ReactElement, () => HTMLElement | null]>([
  ['the board', <KanbanBoard key="board" />, () => screen.queryByTestId('kanban-board')],
  ['the calendar', <CalendarView key="calendar" />, () => screen.queryByTestId('calendar-view')],
  [
    'Meine Projekte',
    <MyProjectsView key="mine" />,
    () => screen.queryByText('Keine zugewiesenen Projekte.'),
  ],
])('AC-839: loading the projects fails on %s', (_view, element, emptyView) => {
  it('shows a German error, not an empty view, and reloads on request', async () => {
    listMock.mockResolvedValue(FAILED);
    await renderAndLoad(element);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Projekte konnten nicht geladen werden.');
    expect(alert).toHaveTextContent(FAILED.error.message);
    expect(emptyView()).not.toBeInTheDocument();

    listMock.mockResolvedValue(LOADED);
    await userEvent.click(within(alert).getByRole('button', { name: 'Erneut versuchen' }));

    expect((await screen.findAllByText(/Fassade Müller/)).length).toBeGreaterThan(0);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps the projects already loaded beside the error', async () => {
    listMock.mockResolvedValue(LOADED);
    await renderAndLoad(element);

    listMock.mockResolvedValue(FAILED);
    await act(() => useProjectStore.getState().fetchProjects());

    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getAllByText(/Fassade Müller/).length).toBeGreaterThan(0);
  });
});
