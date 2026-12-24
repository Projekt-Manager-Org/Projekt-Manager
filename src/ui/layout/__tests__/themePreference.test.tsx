/**
 * The theme on the page: what a choice in the user menu shows, and that a
 * session starts with the user's stored preference (docs/spec/verification.md
 * §15.19). `data-theme` on the document root selects the token set of
 * `tokens.css` (ARCHITECTURE.md § Theming).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AuthUser } from '@/api/client';
import { THEME_PREFERENCE_KEY, type ThemePreference } from '@/config/themeStorage';
import { installMatchMedia, type MatchMediaStub } from '@/test/matchMediaStub';

const loginMock = vi.fn();
const meMock = vi.fn();
const updateSelfMock = vi.fn();

vi.mock('@/api/client', async (importActual) => ({
  ...((await importActual()) as Record<string, unknown>),
  authApi: { login: () => loginMock(), me: () => meMock(), updateSelf: updateSelfMock },
}));
vi.mock('@/state/extractionActions', () => ({
  fetchExtractionConfigured: vi.fn(() => Promise.resolve(false)),
}));
vi.mock('@/pwa/pushClient', async (importActual) => ({
  ...((await importActual()) as Record<string, unknown>),
  dropSubscriptionNotRegisteredForUser: vi.fn(() => Promise.resolve()),
}));

const { useAuthStore } = await import('@/state/authStore');
const { startThemeRuntime } = await import('@/styles/themeRuntime');
const { Header } = await import('@/ui/layout/Header');

const OS_DARK = '(prefers-color-scheme: dark)';

function userWith(themePreference: ThemePreference): AuthUser {
  return {
    id: 'u-1',
    username: 'test',
    displayName: 'Test User',
    roles: ['worker'],
    email: null,
    themePreference,
    pushMuted: false,
  };
}

const shownTheme = () => document.documentElement.getAttribute('data-theme') ?? 'light';

let media: MatchMediaStub;

/** The device: its OS scheme and the preference it applied last. */
function startDevice({ osDark, cached }: { osDark: boolean; cached: ThemePreference }): void {
  media = installMatchMedia(false);
  window.matchMedia(OS_DARK);
  media.changeQuery(OS_DARK, osDark);
  window.localStorage.setItem(THEME_PREFERENCE_KEY, cached);
  startThemeRuntime();
}

beforeEach(() => {
  useAuthStore.setState(useAuthStore.getInitialState(), true);
  updateSelfMock
    .mockReset()
    .mockImplementation(({ themePreference }: { themePreference: ThemePreference }) =>
      Promise.resolve({ ok: true, data: { user: userWith(themePreference) } }),
    );
});

afterEach(() => {
  media.restore();
  window.localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});

/** Picks `label` in the user menu of a user whose stored preference is `from`. */
async function select(from: ThemePreference, label: string): Promise<void> {
  useAuthStore.setState({ authUser: userWith(from), sessionChecked: true });
  render(<Header />);
  await userEvent.click(screen.getByTestId('user-indicator'));
  await userEvent.click(screen.getByRole('button', { name: label }));
}

describe('AC-848: the theme selected in the user menu is shown', () => {
  it.each([
    { label: 'Hell', value: 'light', other: 'dark', osDark: true },
    { label: 'Dunkel', value: 'dark', other: 'light', osDark: false },
  ] as const)('$label, whatever the OS scheme', async ({ label, value, other, osDark }) => {
    startDevice({ osDark, cached: other });
    expect(shownTheme()).toBe(other);

    await select(other, label);

    expect(shownTheme()).toBe(value);
    await waitFor(() => expect(updateSelfMock).toHaveBeenCalledWith({ themePreference: value }));
    act(() => media.changeQuery(OS_DARK, !osDark));
    act(() => media.changeQuery(OS_DARK, osDark));
    expect(shownTheme()).toBe(value);
  });

  it('Systemstandard: the OS scheme, following its changes', async () => {
    startDevice({ osDark: true, cached: 'light' });
    expect(shownTheme()).toBe('light');

    await select('light', 'Systemstandard');

    expect(shownTheme()).toBe('dark');
    act(() => media.changeQuery(OS_DARK, false));
    expect(shownTheme()).toBe('light');
    act(() => media.changeQuery(OS_DARK, true));
    expect(shownTheme()).toBe('dark');
  });
});

describe('AC-754: a refused theme change shows the stored theme', () => {
  it('goes back to it', async () => {
    updateSelfMock.mockResolvedValue({
      ok: false,
      sessionExpired: false,
      category: 'internal',
      error: { message: 'Fehler' },
    });
    startDevice({ osDark: false, cached: 'light' });

    await select('light', 'Dunkel');

    expect(updateSelfMock).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(shownTheme()).toBe('light'));
  });
});

describe("AC-120: a session starts with the user's stored theme preference", () => {
  const session = { ok: true, data: { user: userWith('dark') } };

  it.each([
    { path: 'signing in', start: () => useAuthStore.getState().login('test', 'secret') },
    { path: 'loading with a session', start: () => useAuthStore.getState().checkSession() },
  ])('$path, over what this device applied before', async ({ start }) => {
    loginMock.mockResolvedValue(session);
    meMock.mockResolvedValue(session);
    startDevice({ osDark: false, cached: 'light' });

    await start();
    expect(shownTheme()).toBe('dark');

    // The device's own copy follows, or the next OS change brings the old theme back.
    act(() => media.changeQuery(OS_DARK, true));
    act(() => media.changeQuery(OS_DARK, false));
    expect(shownTheme()).toBe('dark');
  });
});
