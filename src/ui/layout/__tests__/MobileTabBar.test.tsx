/**
 * MobileTabBar — the tabs each role gets (AC-75; ui/index.md §8.7.1). That
 * they open their view at most 768 px wide: `e2e/navigation.spec.ts`.
 */
import { it, expect, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { AuthUser } from '@/api/client';

const { useAuthStore } = await import('@/state/authStore');
const { MobileTabBar } = await import('@/ui/layout/MobileTabBar');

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

/**
 * Owner and office find their secondary views under `Verwaltung`, in the
 * header. A single one, the bookkeeper's `Rechnungen`, is a tab.
 */
const MOBILE_TABS: Record<string, readonly string[]> = {
  owner: ['kanban', 'kalender', 'projekte', 'kunden'],
  office: ['kanban', 'kalender', 'projekte', 'kunden'],
  worker: ['meineProjekte', 'kanban', 'kalender'],
  bookkeeper: ['projekte', 'kunden', 'rechnungen'],
};

beforeEach(() => {
  useAuthStore.setState({
    authUser: null,
    authError: null,
    sessionChecked: true,
  });
});

it.each(Object.entries(MOBILE_TABS))(
  'AC-75: the tab bar offers %s exactly their primary views',
  (role, views) => {
    setAuthUser([role]);
    render(<MobileTabBar />);

    const tabs = screen
      .getAllByTestId(/^tab-bar-/)
      .map((tab) => tab.dataset.testid!.replace('tab-bar-', ''));
    expect(tabs).toEqual(views);
  },
);
