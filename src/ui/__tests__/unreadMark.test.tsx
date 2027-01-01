/** The `Neu` mark on unread projects (verification.md §15.24, unread marks). */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useProjectStore } from '@/state/projectStore';
import { useUIStore } from '@/state/uiStore';
import { useUnreadStore } from '@/state/unreadStore';
import { openAs, PROJECTS, stubServer } from '@/test/stubbedApp';

const liveHandlers = vi.hoisted(() => new Map<string, Set<() => void>>());
vi.mock('@/sse/client', () => ({
  onSseEvent: (name: string, handler: () => void) => {
    const handlers = liveHandlers.get(name) ?? new Set();
    liveHandlers.set(name, handlers.add(handler));
    return () => handlers.delete(handler);
  },
}));

const VIEWED = 'DELETE /api/projects/geplant/unread';

/** What the server holds for the signed-in user. */
let unread: string[];
let changes: string[];

const failed = () =>
  new Response(JSON.stringify({ code: 'SERVER_ERROR', message: 'Serverfehler' }), {
    status: 500,
    headers: { 'Content-Type': 'application/json' },
  });

/** `ends`: whether the server ends a mark, or fails. */
function serve({ ends = true, projects = PROJECTS, answers = {} } = {}): void {
  changes = stubServer({
    answers: {
      '/api/projects': { data: projects, total: projects.length },
      '/api/projects/unread': () => ({ projectIds: unread }),
      ...answers,
    },
    write: () => {
      if (!ends) return failed();
      unread = unread.filter((id) => !changes.includes(`DELETE /api/projects/${id}/unread`));
      return new Response(null, { status: 204 });
    },
  });
}

/** An event marks the project unread for the user while the app is open. */
async function eventOn(projectId: string): Promise<void> {
  changes.length = 0;
  unread = [projectId];
  await act(async () => liveHandlers.get('unread_changed')?.forEach((handler) => handler()));
}

function show(state: DocumentVisibilityState): void {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state);
  act(() => void document.dispatchEvent(new Event('visibilitychange')));
}

const card = (id: string) => screen.findByTestId(`project-card-${id}`);
const mark = (scope: HTMLElement) => within(scope).queryByText('Neu');

beforeEach(() => {
  useProjectStore.setState(useProjectStore.getInitialState(), true);
  useUnreadStore.setState(useUnreadStore.getInitialState(), true);
  useUIStore.setState(useUIStore.getInitialState(), true);
  unread = ['geplant'];
  changes = [];
  liveHandlers.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('AC-960: an unread project is marked', () => {
  it('on its card on the board, and no other card is', async () => {
    serve();
    openAs('office', '/kanban');

    await waitFor(async () => expect(mark(await card('geplant'))).toBeVisible());
    expect(mark(await card('faellig'))).toBeNull();
  });

  it('on its row in Meine Projekte, and no other row is', async () => {
    const assignedWorkers = [{ userId: 'u-me', displayName: 'Ich' }];
    serve({ projects: PROJECTS.map((p) => ({ ...p, assignedWorkers })) });
    openAs('worker', '/meine-projekte');

    const row = await screen.findByTestId('my-project-row-geplant');
    await waitFor(() => expect(mark(row)).toBeVisible());
    expect(mark(screen.getByTestId('my-project-row-faellig'))).toBeNull();
  });
});

describe('AC-929: viewing the page of an unread project ends the mark', () => {
  it('when the user opens it', async () => {
    serve();
    const router = openAs('office', '/projects/geplant');
    await waitFor(() => expect(changes).toContain(VIEWED));

    await act(() => router.navigate('/kanban'));

    const viewed = await card('geplant');
    await waitFor(() => expect(mark(viewed)).toBeNull());
  });

  it('when an event marks it while the user views it', async () => {
    unread = [];
    serve();
    openAs('office', '/projects/geplant');
    await screen.findByTestId('project-detail-page');

    await eventOn('geplant');

    await waitFor(() => expect(changes).toContain(VIEWED));
  });

  it('again when an event marks it before the marks are reloaded', async () => {
    const views = () => changes.filter((change) => change === VIEWED).length;
    serve({
      answers: {
        '/api/projects/unread': () => ({ projectIds: views() < 2 ? ['geplant'] : [] }),
      },
    });
    openAs('office', '/projects/geplant');

    await waitFor(() => expect(views()).toBe(2));
  });

  it('also when the marks could not be loaded', async () => {
    serve({ answers: { '/api/projects/unread': failed } });
    openAs('office', '/projects/geplant');

    await waitFor(() => expect(changes).toEqual([VIEWED]));
  });

  it('but not while the page cannot show the project', async () => {
    serve({
      projects: PROJECTS.filter((p) => p.id !== 'geplant'),
      answers: { '/api/projects/geplant': failed },
    });
    openAs('office', '/projects/geplant');

    expect(await screen.findByText('Serverfehler')).toBeVisible();
    await waitFor(() => expect(useUnreadStore.getState().projectIds).toContain('geplant'));
    expect(changes).toEqual([]);
  });

  it('in a hidden tab, only once the user returns to it', async () => {
    unread = [];
    serve();
    openAs('office', '/projects/geplant');
    await screen.findByTestId('project-detail-page');
    show('hidden');

    await eventOn('geplant');
    expect(changes).toEqual([]);

    show('visible');
    await waitFor(() => expect(changes).toContain(VIEWED));
  });

  it('but the panel over the board does not', async () => {
    serve();
    openAs('office', '/kanban');
    const unreadCard = await card('geplant');
    await waitFor(() => expect(mark(unreadCard)).toBeVisible());

    fireEvent.click(unreadCard);

    expect(await screen.findByRole('button', { name: 'Öffnen' })).toBeVisible();
    expect(changes).toEqual([]);
    expect(mark(unreadCard)).toBeVisible();
  });
});

describe('AC-957: the filter of the board outlasts a visit to a project page', () => {
  it.each([
    ['Back', (router: ReturnType<typeof openAs>) => act(() => router.navigate(-1))],
    ['the navigation', () => fireEvent.click(screen.getByTestId('view-toggle-kanban'))],
  ])('left with %s', async (_way, leave) => {
    unread = ['geplant', 'faellig'];
    serve({ projects: [...PROJECTS, { ...PROJECTS[0]!, id: 'gelesen' }] });
    const router = openAs('office', '/kanban');
    fireEvent.click(await screen.findByRole('button', { name: '2 neu' }));
    expect(screen.queryByTestId('project-card-gelesen')).toBeNull();

    // The side panel would not end the mark, so the click leads to the page.
    fireEvent.click(await card('geplant'));
    await screen.findByTestId('project-detail-page');
    await waitFor(() => expect(useUnreadStore.getState().projectIds).not.toContain('geplant'));
    await leave(router);

    expect(await card('faellig')).toBeVisible();
    expect(screen.queryByTestId('project-card-geplant')).toBeNull();
    expect(screen.queryByTestId('project-card-gelesen')).toBeNull();
  });
});

it('AC-963: a visit to the calendar removes the filter of the board', async () => {
  serve();
  openAs('office', '/kanban');
  fireEvent.click(await screen.findByRole('button', { name: '1 neu' }));
  expect(screen.queryByTestId('project-card-faellig')).toBeNull();

  fireEvent.click(screen.getByTestId('view-toggle-kalender'));
  await screen.findByTestId('calendar-view');
  fireEvent.click(screen.getByTestId('view-toggle-kanban'));

  expect(await card('faellig')).toBeVisible();
  expect(await card('geplant')).toBeVisible();
});

describe('AC-962: the board shows no `0 neu` unless it knows that nothing is unread', () => {
  const unreadCounter = () => screen.queryByRole('button', { name: /^\d+ neu$/ });

  it('marks loaded, none unread: a zero', async () => {
    unread = [];
    serve();
    openAs('office', '/kanban');
    expect(await screen.findByRole('button', { name: '0 neu' })).toBeDisabled();
  });

  it('marks not loaded yet: no number', async () => {
    serve({ answers: { '/api/projects/unread': () => new Promise(() => {}) } });
    openAs('office', '/kanban');
    await card('geplant');
    expect(unreadCounter()).toBeNull();
  });

  it('last load failed: no number, but the marks loaded before still count', async () => {
    let answer: () => unknown = () => ({ projectIds: ['geplant'] });
    serve({ answers: { '/api/projects/unread': () => answer() } });
    openAs('office', '/kanban');
    expect(await screen.findByRole('button', { name: '1 neu' })).toBeVisible();

    answer = failed;
    await eventOn('geplant');
    await screen.findByRole('alert');
    expect(unreadCounter()).toHaveAccessibleName('1 neu');

    answer = () => ({ projectIds: [] });
    await eventOn('geplant');
    expect(await screen.findByRole('button', { name: '0 neu' })).toBeVisible();

    answer = failed;
    await eventOn('geplant');
    await screen.findByRole('alert');
    expect(unreadCounter()).toBeNull();
  });
});

it('AC-930: a mark that could not be ended stays, without an error message', async () => {
  serve({ ends: false });
  const router = openAs('office', '/projects/geplant');
  await waitFor(() => expect(changes).toContain(VIEWED));

  await act(() => router.navigate('/kanban'));

  expect(mark(await card('geplant'))).toBeVisible();
  expect(screen.queryByRole('alert')).toBeNull();
});

describe('AC-932: the marks cannot be loaded', () => {
  it.each([
    ['the board', 'office', '/kanban'],
    ['Meine Projekte', 'worker', '/meine-projekte'],
  ] as const)('%s says so, and `Erneut versuchen` loads them', async (_view, role, path) => {
    const assignedWorkers = [{ userId: 'u-me', displayName: 'Ich' }];
    let answer: () => unknown = failed;
    stubServer({
      answers: {
        '/api/projects': { data: PROJECTS.map((p) => ({ ...p, assignedWorkers })), total: 3 },
        '/api/projects/unread': () => answer(),
      },
    });
    openAs(role, path);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Serverfehler');

    answer = () => ({ projectIds: ['geplant'] });
    fireEvent.click(within(alert).getByRole('button', { name: 'Erneut versuchen' }));

    expect(await screen.findByText('Neu')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('marks already loaded stay', async () => {
    let answer: () => unknown = () => ({ projectIds: ['geplant'] });
    stubServer({ answers: { '/api/projects/unread': () => answer() } });
    openAs('office', '/kanban');
    expect(await screen.findByText('Neu')).toBeVisible();

    answer = failed;
    await eventOn('faellig');

    expect(await screen.findByRole('alert')).toHaveTextContent('Serverfehler');
    expect(mark(await card('geplant'))).toBeVisible();
  });
});
