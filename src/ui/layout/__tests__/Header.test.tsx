/**
 * Header — the views it offers each role (AC-75).
 * `src/config/__tests__/routes.test.ts` checks the route table against
 * ui/index.md §8.7.1; this file checks that the Header shows it. The email
 * intake entry is in `src/ui/__tests__/offeredControls.test.tsx` (AC-852).
 */
import { it, expect, beforeEach, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { AuthUser } from '@/api/client';

vi.mock('@/state/extractionActions', () => ({
  fetchExtractionConfigured: async () => true,
}));

const { useAuthStore } = await import('@/state/authStore');
const { Header } = await import('@/ui/layout/Header');

function setAuthUser(roles: string[]): void {
  const user: AuthUser = {
    id: 'u-1',
    username: 'test',
    displayName: 'Test User',
    roles,
    email: null,
    themePreference: 'system',
    pushMuted: false,
  };
  useAuthStore.setState({
    authUser: user,
    authError: null,
    sessionChecked: true,
  });
}

/** ui/index.md §8.7.1, in its order. */
const MATRIX: Record<string, readonly string[]> = {
  owner: [
    'kanban',
    'kalender',
    'projekte',
    'kunden',
    'rechnungen',
    'benutzer',
    'daten',
    'aktivitaet',
    'benachrichtigungen',
  ],
  office: ['kanban', 'kalender', 'projekte', 'kunden', 'rechnungen', 'daten', 'aktivitaet'],
  worker: ['meineProjekte', 'kanban', 'kalender'],
  bookkeeper: ['projekte', 'kunden', 'rechnungen'],
};

/** Two or more secondary views share the `Verwaltung` menu; a single one stands inline. */
const ROLES_WITH_ADMIN_MENU = new Set(['owner', 'office']);

beforeEach(() => {
  useAuthStore.setState({
    authUser: null,
    authError: null,
    sessionChecked: true,
  });
});

it.each(Object.entries(MATRIX))(
  'AC-75: the header offers %s exactly the views of their role',
  (role, views) => {
    setAuthUser([role]);
    render(<Header />);

    const adminMenu = screen.queryByTestId('nav-admin-trigger');
    expect(adminMenu !== null).toBe(ROLES_WITH_ADMIN_MENU.has(role));
    if (adminMenu) fireEvent.click(adminMenu);

    const offered = screen
      .getAllByTestId(/^view-toggle-/)
      .map((entry) => entry.dataset.testid!.replace('view-toggle-', ''));
    expect(offered).toEqual(views);
  },
);
