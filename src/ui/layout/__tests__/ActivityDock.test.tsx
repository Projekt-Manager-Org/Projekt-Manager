/** Activity dock: what it lists, and how it opens (verification.md §15.32). */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react';
import type { ApiResult, AuthUser } from '@/api/client';
import { STRINGS } from '@/config/strings';
import type { AuditListParams, AuditListResponse } from '@/domain/audit';
import { auditEntries, auditPage } from '@/test/fixtures/auditEntries';

const list = vi.fn<(params: AuditListParams) => Promise<ApiResult<AuditListResponse>>>();

vi.mock('@/sse/client', () => ({ onSseEvent: () => () => {} }));

vi.mock('@/api/client', async (importActual) => ({
  ...((await importActual()) as Record<string, unknown>),
  auditApi: { list: (params: AuditListParams) => list(params) },
}));

const { useAuthStore } = await import('@/state/authStore');
const { ActivityDock } = await import('@/ui/layout/ActivityDock');

beforeEach(() => {
  const user: AuthUser = {
    id: 'u-1',
    username: 'owner',
    displayName: 'Ola Owner',
    roles: ['owner'],
    email: null,
    themePreference: 'system',
    pushMuted: false,
  };
  useAuthStore.setState({ authUser: user, authError: null, sessionChecked: true });
  const every = auditEntries(3);
  list
    .mockReset()
    .mockImplementation(async (params) =>
      auditPage(params.recipientScope ? every.slice(1, 2) : every, params),
    );
});

afterEach(() => {
  cleanup();
  useAuthStore.setState({ authUser: null, authError: null, sessionChecked: true });
});

const header = () => screen.getByRole('button', { name: /^Aktivität/ });
const isOpen = () => screen.queryByTestId('activity-dock-feed') !== null;

/** Presses a key; returns whether the browser is left to act on it too. */
function press(target: Window | Element, init: KeyboardEventInit): boolean {
  const event = createEvent.keyDown(target, { cancelable: true, ...init });
  fireEvent(target, event);
  return !event.defaultPrevented;
}

it('AC-863: the dock lists every entry, not only the own notifications', async () => {
  render(<ActivityDock />);
  fireEvent.click(header());
  expect(await screen.findAllByText(/Kunde \d$/)).toHaveLength(3);
  const { offset: _offset, limit: _limit, ...filters } = list.mock.lastCall![0];
  expect(filters).toEqual({});
});

it('AC-640: a click on the header opens and closes the dock', () => {
  render(<ActivityDock />);
  expect(header()).toHaveTextContent(STRINGS.layout.activityDockShortcutHint);
  expect(isOpen()).toBe(false);
  fireEvent.click(header());
  expect(isOpen()).toBe(true);
  fireEvent.click(header());
  expect(isOpen()).toBe(false);
});

it.each([
  ['Alt+A', { key: 'a', altKey: true }],
  ['Option+A on macOS, which types å', { key: 'å', code: 'KeyA', altKey: true }],
])('AC-640: %s opens and closes the dock, and does nothing else', (_keys, init) => {
  render(<ActivityDock />);
  expect(press(window, init)).toBe(false);
  expect(isOpen()).toBe(true);
  expect(press(window, init)).toBe(false);
  expect(isOpen()).toBe(false);
});

it('AC-640: Alt+A typed into a field is left alone', () => {
  render(
    <>
      <input aria-label="Name" />
      <ActivityDock />
    </>,
  );
  expect(press(screen.getByLabelText('Name'), { key: 'a', altKey: true })).toBe(true);
  expect(isOpen()).toBe(false);
});
