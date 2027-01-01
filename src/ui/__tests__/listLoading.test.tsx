/** AC-951: what a view shows until its list has loaded. <App /> with only `fetch` stubbed. */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import type { Role } from '@/config/permissions';
import { useAuthStore } from '@/state/authStore';
import { deferred } from '@/test/dialogInFlight';
import { installMatchMedia, type MatchMediaStub } from '@/test/matchMediaStub';
import { openAs, stubServer } from '@/test/stubbedApp';

let media: MatchMediaStub | undefined;

afterEach(() => {
  // Clears the stores, as every sign-out does.
  act(() => useAuthStore.getState().handleSessionExpired());
  media?.restore();
  media = undefined;
  vi.unstubAllGlobals();
});

const LOADING = 'Laden...';

interface View {
  view: string;
  role: Role;
  path: string;
  list: string;
  /** What the loaded, empty view shows: counts, and that there is nothing. */
  empty: RegExp[];
  /** No column has room: the collapsed ones show their counts too. */
  narrow?: boolean;
}

describe('AC-951: until the first answer a view says that it is loading, not that there is nothing', () => {
  it.each<View>([
    {
      view: 'the board',
      role: 'office',
      path: '/kanban',
      list: 'projects',
      empty: [/Anfrage \(0\)/],
    },
    {
      view: 'the collapsed board',
      role: 'office',
      path: '/kanban',
      list: 'projects',
      empty: [/Erledigt0/],
      narrow: true,
    },
    {
      view: 'the calendar',
      role: 'office',
      path: '/calendar',
      list: 'projects',
      empty: [/MoDiMi/],
    },
    {
      view: 'Meine Projekte',
      role: 'worker',
      path: '/meine-projekte',
      list: 'projects',
      empty: [/Keine zugewiesenen Projekte/],
    },
    {
      view: 'the project list',
      role: 'office',
      path: '/projects',
      list: 'projects',
      empty: [/Keine Ergebnisse/],
    },
    {
      view: 'the customer list',
      role: 'office',
      path: '/customers',
      list: 'customers',
      empty: [/Keine Ergebnisse/],
    },
    {
      view: 'the user list',
      role: 'owner',
      path: '/users',
      list: 'users',
      empty: [/Keine Ergebnisse/],
    },
    {
      view: 'the invoice list',
      role: 'office',
      path: '/rechnungen',
      list: 'invoices',
      empty: [/Keine Rechnungen/],
    },
    {
      view: 'Aktivität',
      role: 'office',
      path: '/audit',
      list: 'audit',
      empty: [/Keine Benachrichtigungen für Sie/],
    },
  ])('$view', async ({ role, path, list, empty, narrow = false }) => {
    media = installMatchMedia(narrow);
    const answer = deferred<unknown>();
    stubServer({ answers: { [`/api/${list}`]: () => answer.promise } });
    openAs(role, path);

    const main = await screen.findByRole('main');
    expect(await within(main).findByText(LOADING)).toBeVisible();
    for (const text of empty) expect(main).not.toHaveTextContent(text);

    await act(async () => answer.resolve({ data: [], customers: [], users: [], total: 0 }));

    await waitFor(() => expect(within(main).queryByText(LOADING)).toBeNull());
    for (const text of empty) expect(main).toHaveTextContent(text);
  });

  it('a project loaded by its own page does not pass for the whole list', async () => {
    stubServer({ answers: { '/api/projects': undefined } });
    const router = openAs('office', '/projects/geplant');
    await screen.findByTestId('project-detail-page');

    await act(() => router.navigate('/kanban'));

    const main = screen.getByRole('main');
    expect(within(main).getByText(LOADING)).toBeVisible();
    expect(main).not.toHaveTextContent(/\d/);
  });
});
