/**
 * An archived project can sit in the project store: its open page loads it
 * by id. The board, the calendar and `Meine Projekte` still leave it out
 * (AC-497).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ReactElement } from 'react';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import type { Project } from '@/domain/types';

vi.mock('@/api/client', async (importActual) => ({
  ...((await importActual()) as Record<string, unknown>),
  projectApi: { list: vi.fn(() => new Promise(() => {})) },
}));

const { KanbanBoard } = await import('@/ui/kanban/KanbanBoard');
const { CalendarView } = await import('@/ui/calendar/CalendarView');
const { MyProjectsView } = await import('@/ui/myprojects/MyProjectsView');
const { useAuthStore } = await import('@/state/authStore');
const { useProjectStore } = await import('@/state/projectStore');
const { useUIStore } = await import('@/state/uiStore');
const { App } = await import('@/App');

const ME = { userId: 'u-me', displayName: 'Ich' };

function project(id: string, overrides: Partial<Project> = {}): Project {
  return {
    id,
    number: `P-${id}`,
    title: `Projekt ${id}`,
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
    ...overrides,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 20, 12) });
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
  useUIStore.setState({ selectedProjectId: null });
  vi.useRealTimers();
});

describe('AC-497: an archived project held by the store', () => {
  it.each<[string, ReactElement]>([
    ['the board', <KanbanBoard key="board" />],
    ['the calendar', <CalendarView key="calendar" />],
    ['Meine Projekte', <MyProjectsView key="mine" />],
  ])('is not shown by %s', (_view, element) => {
    useProjectStore.setState({
      projects: [project('aktiv'), project('archiviert', { deleted: true })],
      loading: false,
    });
    render(<MemoryRouter>{element}</MemoryRouter>);

    expect(screen.getAllByText(/Projekt aktiv/).length).toBeGreaterThan(0);
    expect(screen.queryAllByText(/Projekt archiviert/)).toEqual([]);
  });

  it('closes the side panel that was open on it', () => {
    useProjectStore.setState({ projects: [project('p-1')] });
    useUIStore.setState({ selectedProjectId: 'p-1' });
    render(
      <MemoryRouter initialEntries={['/kanban']}>
        <App />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('detail-panel')).toBeInTheDocument();

    act(() => useProjectStore.setState({ projects: [project('p-1', { deleted: true })] }));

    expect(screen.queryByTestId('detail-panel')).toBeNull();
  });

  it('is not counted among the projects without dates', () => {
    const undated = { plannedStart: null, plannedEnd: null };
    useProjectStore.setState({
      projects: [project('aktiv', undated), project('archiviert', { ...undated, deleted: true })],
    });

    expect(useProjectStore.getState().getSummary().projectsWithoutDates).toBe(1);
  });
});
