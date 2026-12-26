/**
 * The push controls of the user menu (verification.md §15.24), with the real
 * push client and auth store; the browser's push side and `fetch` are stubbed.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AuthUser } from '@/api/client';
import { useAuthStore } from '@/state/authStore';
import { stubPushBrowser, THIS_DEVICE } from '@/test/pushBrowserStub';
import { PushSubscriptionControls } from '../PushSubscriptionControls';

const REFUSED = 'Vom Server abgelehnt.';
const OTHER_DEVICE = 'https://push.test.example/other-device';

/** The server: the user's devices and mute, its push key, whether it refuses changes. */
let server: { devices: string[]; key: string | null; refuses: boolean; pushMuted: boolean };
let sent: { method: string; path: string; body: unknown }[];

const USER = { id: 'u-1', username: 'owner', displayName: 'Owner', roles: ['owner'] };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

function answer(method: string, url: URL, body: Record<string, unknown>): Response {
  if (method === 'GET' && url.pathname === '/api/push/vapid-public-key') {
    return json({ vapidPublicKey: server.key });
  }
  if (url.pathname === '/api/auth/login' || (method === 'GET' && url.pathname === '/api/auth/me')) {
    return json({ user: { ...USER, pushMuted: server.pushMuted } });
  }
  sent.push({ method, path: url.pathname, body });
  if (server.refuses) return json({ code: 'SERVER_ERROR', message: REFUSED }, 500);
  switch (`${method} ${url.pathname}`) {
    case 'POST /api/push-subscriptions':
      server.devices.push(String(body.endpoint));
      return json({}, 201);
    case 'DELETE /api/push-subscriptions':
      server.devices = server.devices.filter((d) => d !== url.searchParams.get('endpoint'));
      return new Response(null, { status: 204 });
    case 'PATCH /api/auth/me':
      return json({ user: { ...useAuthStore.getState().authUser, ...body } });
    default:
      throw new Error(`unexpected request: ${method} ${url.pathname}`);
  }
}

beforeEach(() => {
  server = { devices: [], key: '-_8', refuses: false, pushMuted: false };
  sent = [];
  vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) =>
    answer(
      init.method ?? 'GET',
      new URL(input, window.location.origin),
      init.body ? JSON.parse(String(init.body)) : {},
    ),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function openMenu({ pushMuted = false } = {}): void {
  cleanup();
  useAuthStore.setState({
    authUser: { ...USER, pushMuted } as AuthUser,
    sessionChecked: true,
  });
  render(<PushSubscriptionControls />);
}

const activate = () => screen.findByRole('button', { name: 'Push-Benachrichtigungen aktivieren' });
const unregister = () => screen.findByRole('button', { name: 'Gerät abmelden' });
/** Every button the group offers. */
const offered = () => screen.queryAllByRole('button').map((button) => button.textContent);

describe('registering the device', () => {
  it('AC-674, AC-861: registers it with its keys, then offers Gerät abmelden, also after a reload', async () => {
    const browser = stubPushBrowser();
    openMenu();

    await userEvent.click(await activate());

    await unregister();
    expect(offered()).toEqual(['Gerät abmelden']);
    expect(browser.subscribe).toHaveBeenCalledWith({
      // Chrome refuses a subscription for silent pushes.
      userVisibleOnly: true,
      applicationServerKey: new Uint8Array([0xfb, 0xff]).buffer,
    });
    expect(sent).toEqual([
      {
        method: 'POST',
        path: '/api/push-subscriptions',
        body: {
          endpoint: THIS_DEVICE,
          keys: { p256dh: '-_8', auth: 'AQ' },
          userAgent: navigator.userAgent,
        },
      },
    ]);

    openMenu();
    await unregister();
    expect(offered()).toEqual(['Gerät abmelden']);
  });

  it.each<[string, (browser: ReturnType<typeof stubPushBrowser>) => void, string]>([
    [
      'the browser refuses',
      ({ subscribe }) => void subscribe.mockRejectedValue(new DOMException('', 'AbortError')),
      'Anmeldung für Push-Benachrichtigungen fehlgeschlagen.',
    ],
    [
      // Seen with Firefox on Android.
      'the browser returns no subscription',
      ({ subscribe }) => void subscribe.mockResolvedValue(null),
      'Anmeldung für Push-Benachrichtigungen fehlgeschlagen.',
    ],
    [
      'the server has no push key',
      () => void (server.key = null),
      'Push-Benachrichtigungen sind auf diesem Server nicht konfiguriert.',
    ],
    ['the server refuses', () => void (server.refuses = true), REFUSED],
  ])(
    'AC-755, AC-861: %s: names the failure and keeps offering aktivieren, also after a reload',
    async (_, fail, message) => {
      fail(stubPushBrowser());
      openMenu();

      await userEvent.click(await activate());

      expect(await screen.findByRole('alert')).toHaveTextContent(message);
      expect(offered()).toEqual(['Push-Benachrichtigungen aktivieren']);

      openMenu();
      await activate();
      expect(offered()).toEqual(['Push-Benachrichtigungen aktivieren']);
    },
  );

  const BLOCKED = /für diese Webseite blockiert/;

  it('AC-861: is not offered while the browser blocks push', async () => {
    stubPushBrowser({ permission: 'denied' });
    openMenu();

    expect(screen.getByText(BLOCKED)).toBeInTheDocument();
    expect(offered()).toEqual([]);
  });

  // An iPhone, unless the app is installed. jsdom has no push either.
  it('AC-861: is not offered in a browser without push', () => {
    openMenu();

    expect(screen.getByText(/unterstützt keine Push/)).toBeInTheDocument();
    expect(offered()).toEqual([]);
  });

  it('AC-861: is no longer offered once the user blocks the prompt', async () => {
    stubPushBrowser({ answer: 'denied' });
    openMenu();

    await userEvent.click(await activate());

    expect(await screen.findByText(BLOCKED)).toBeInTheDocument();
    expect(offered()).toEqual([]);
    expect(sent).toEqual([]);
  });
});

describe('unregistering the device', () => {
  it('AC-675, AC-861: removes only its registration, then offers aktivieren', async () => {
    const browser = stubPushBrowser({ permission: 'granted', subscribed: true });
    server.devices = [THIS_DEVICE, OTHER_DEVICE];
    openMenu();

    await userEvent.click(await unregister());

    await activate();
    expect(offered()).toEqual(['Push-Benachrichtigungen aktivieren']);
    expect(server.devices).toEqual([OTHER_DEVICE]);
    expect(browser.isSubscribed()).toBe(false);
    expect(browser.requestPermission).not.toHaveBeenCalled();
  });

  // The same call signs the device off on sign-out: pushRegistrationOnAuth.test.ts.
  it('AC-755, AC-655, AC-861: when the server fails, shows a message and still offers abmelden; the browser takes no more pushes', async () => {
    const browser = stubPushBrowser({ permission: 'granted', subscribed: true });
    server.refuses = true;
    openMenu();

    await userEvent.click(await unregister());

    expect(await screen.findByRole('alert')).toHaveTextContent(/\S/);
    expect(offered()).toEqual(['Gerät abmelden']);
    expect(browser.isSubscribed()).toBe(false);
  });
});

describe('Stummschalten', () => {
  const mute = () => screen.getByRole<HTMLInputElement>('checkbox', { name: 'Stummschalten' });

  const signIn = () => useAuthStore.getState().login('owner', 'secret');
  const reload = () => useAuthStore.getState().checkSession();

  it.each([
    { stored: true, after: 'sign-in', start: signIn },
    { stored: false, after: 'sign-in', start: signIn },
    { stored: true, after: 'a reload', start: reload },
    { stored: false, after: 'a reload', start: reload },
  ])(
    'AC-658: after $after shows the stored mute ($stored), and sets the other',
    async ({ stored, start }) => {
      const { requestPermission } = stubPushBrowser();
      server.pushMuted = stored;
      openMenu({ pushMuted: !stored });
      await start();
      await waitFor(() => expect(mute().checked).toBe(stored));

      await userEvent.click(mute());

      expect(mute().checked).toBe(!stored);
      await waitFor(() =>
        expect(sent).toEqual([
          { method: 'PATCH', path: '/api/auth/me', body: { pushMuted: !stored } },
        ]),
      );
      expect(requestPermission).not.toHaveBeenCalled();
    },
  );

  it('AC-754: a refused change shows the stored mute', async () => {
    stubPushBrowser();
    server.refuses = true;
    openMenu({ pushMuted: false });

    await userEvent.click(mute());

    await waitFor(() => expect(sent).toHaveLength(1));
    await waitFor(() => expect(mute()).not.toBeChecked());
  });
});
