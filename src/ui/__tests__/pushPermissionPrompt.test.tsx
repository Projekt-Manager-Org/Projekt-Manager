/**
 * AC-201 over the whole page, from its entry file to the user menu: a browser
 * prompt the user did not ask for, once blocked, cannot be asked again (ADR-0023).
 */

import { it, expect, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { stubPushBrowser } from '@/test/pushBrowserStub';

const USER = {
  id: 'u-1',
  username: 'anna',
  displayName: 'Anna',
  roles: ['owner'],
  email: null,
  themePreference: 'system',
  pushMuted: false,
};

const openUserMenu = async () => userEvent.click(await screen.findByTestId('user-menu-trigger'));

it('AC-201: over a page load, sign-out and sign-in the browser asks for push permission only on Push-Benachrichtigungen aktivieren, once', async () => {
  const { register, requestPermission } = stubPushBrowser();
  vi.stubGlobal('fetch', async (input: string) => {
    const answers: Record<string, () => Response> = {
      '/api/auth/me': () => new Response(JSON.stringify({ user: USER })),
      '/api/auth/logout': () => new Response(null, { status: 204 }),
      '/api/auth/login': () => new Response(JSON.stringify({ user: USER })),
    };
    return answers[input]?.() ?? new Promise(() => {});
  });
  document.body.innerHTML = '<div id="root"></div>';

  await import('@/main');
  await openUserMenu();
  await userEvent.click(await screen.findByTestId('logout-button'));
  await userEvent.type(await screen.findByTestId('login-username'), 'anna');
  await userEvent.type(screen.getByTestId('login-password'), 'secret');
  await userEvent.click(screen.getByTestId('login-submit'));
  await openUserMenu();
  const activate = await screen.findByRole('button', {
    name: 'Push-Benachrichtigungen aktivieren',
  });
  expect(requestPermission).not.toHaveBeenCalled();

  await userEvent.dblClick(activate);

  await waitFor(() => expect(requestPermission).toHaveBeenCalled());
  // Without a service worker, activating waits forever (AC-674).
  expect(register).toHaveBeenCalledWith('/sw.js');
  expect(requestPermission).toHaveBeenCalledTimes(1);
  // Loading the whole app takes most of the default 5 s.
}, 20_000);
