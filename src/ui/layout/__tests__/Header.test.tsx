/**
 * Header — the views it offers each role (AC-75) and the email intake entry
 * (AC-734). `src/config/__tests__/routes.test.ts` checks the route table
 * against ui/index.md §8.7.1; this file checks that the Header shows it.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { fireEvent } from '@testing-library/react';
import type { AuthUser } from '@/api/client';

// The extraction status is server state (AC-734); each test sets the answer.
vi.mock('@/state/extractionActions', () => ({
  fetchExtractionConfigured: vi.fn(),
}));
const { fetchExtractionConfigured } = await import('@/state/extractionActions');
const mockFetchExtractionConfigured = vi.mocked(fetchExtractionConfigured);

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
  mockFetchExtractionConfigured.mockReset();
  mockFetchExtractionConfigured.mockResolvedValue(true);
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

describe('Header — email intake entry (AC-734)', () => {
  it('AC-734: shows the email intake entry to a customer:write holder while extraction is configured', async () => {
    setAuthUser(['office']);
    render(<Header />);

    expect(await screen.findByTestId('extract-button')).toBeInTheDocument();
  });

  it('AC-734: shows no email intake entry while extraction is not configured', async () => {
    mockFetchExtractionConfigured.mockResolvedValue(false);
    setAuthUser(['office']);
    render(<Header />);

    await waitFor(() => expect(mockFetchExtractionConfigured).toHaveBeenCalled());
    // Let the resolved status commit before asserting the absence.
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByTestId('extract-button')).not.toBeInTheDocument();
  });
});
