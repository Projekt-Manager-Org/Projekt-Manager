/**
 * #1572: the page title names the current page (ui/index.md §8.1.2).
 *
 * <App /> with the real routes and stores; only `fetch` is stubbed.
 */

import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useProjectStore } from '@/state/projectStore';
import { openAs, PROJECTS, stubServer } from '@/test/stubbedApp';

const APP_NAME = 'App-Name';
const PROJECT_PATH = '/projects/geplant';
const PROJECT_TITLE = 'P-geplant Projekt geplant';

const titleBecomes = (title: string) => waitFor(() => expect(document.title).toBe(title));

beforeEach(() => {
  // Stands in for the title in `index.html`.
  document.title = APP_NAME;
});

afterEach(() => {
  useProjectStore.setState({ projects: [] });
  vi.unstubAllGlobals();
});

it("#1572: the worker's own view has its navigation label", async () => {
  stubServer();
  openAs('worker', '/meine-projekte');
  await titleBecomes('Meine Projekte');
});

it('#1572: each other view has its navigation label', async () => {
  stubServer();
  const router = openAs('owner', '/kanban');
  await titleBecomes('Kanban');

  for (const [path, label] of [
    ['/calendar', 'Kalender'],
    ['/projects', 'Projekte'],
    ['/customers', 'Kunden'],
    ['/rechnungen', 'Rechnungen'],
    ['/users', 'Benutzer'],
    ['/daten', 'Daten'],
    ['/audit', 'Aktivität'],
    ['/benachrichtigungen', 'Benachrichtigungen'],
  ] as const) {
    await act(async () => void router.navigate(path));
    await titleBecomes(label);
  }
});

it('#1572: a project has its number and title, also after a rename', async () => {
  const renamed = { ...PROJECTS[0]!, title: 'Neuer Titel' };
  stubServer({ write: () => new Response(JSON.stringify(renamed)) });
  const router = openAs('office', '/projects');
  await titleBecomes('Projekte');

  await act(async () => void router.navigate(PROJECT_PATH));
  await titleBecomes(PROJECT_TITLE);
  await act(async () => void (await useProjectStore.getState().updateProject('geplant', renamed)));
  await titleBecomes('P-geplant Neuer Titel');

  await act(async () => void router.navigate(-1));
  await titleBecomes('Projekte');
});

it('#1572: an invoice has its number', async () => {
  stubServer();
  openAs('office', '/rechnungen/issued');
  await titleBecomes('RE-2026-0001');
});

it.each([
  { page: 'a view the user may not access', path: '/users', shows: 'not-permitted-view' },
  {
    page: 'a project that does not exist',
    path: '/projects/fehlt',
    shows: 'project-detail-not-found',
  },
])('#1572: $page has the app name', async ({ path, shows }) => {
  stubServer({
    answers: {
      '/api/projects/fehlt': new Response(JSON.stringify({ code: 'NOT_FOUND', message: '' }), {
        status: 404,
      }),
    },
  });
  const router = openAs('worker', '/kanban');
  await titleBecomes('Kanban');

  await act(async () => void router.navigate(path));
  await screen.findByTestId(shows);
  expect(document.title).toBe(APP_NAME);
});

it('#1572: a project still loading has the app name', async () => {
  stubServer({ answers: { '/api/projects': undefined, [`/api${PROJECT_PATH}`]: undefined } });
  const router = openAs('office', '/projects');
  await titleBecomes('Projekte');

  await act(async () => void router.navigate(PROJECT_PATH));
  await titleBecomes(APP_NAME);
});

it('#1572: the login screen has the app name', async () => {
  stubServer({ write: () => new Response(null, { status: 204 }) });
  openAs('office', PROJECT_PATH);
  await titleBecomes(PROJECT_TITLE);

  await userEvent.click(screen.getByTestId('user-menu-trigger'));
  await userEvent.click(screen.getByTestId('logout-button'));
  await titleBecomes(APP_NAME);
});
