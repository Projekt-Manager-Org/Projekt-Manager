/** The page in place of the app after a render crash. jsdom cannot reload. */

import { it, expect, vi, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { STRINGS } from '@/config/strings';
import { APP_ROUTES } from '@/router';

vi.mock('@/App', () => ({
  App: () => {
    throw new Error('boom');
  },
}));

afterEach(() => vi.restoreAllMocks());

it('#1508: a render crash shows a German sentence and Neu laden; its details only the console', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  render(<RouterProvider router={createMemoryRouter(APP_ROUTES)} />);

  await screen.findByRole('button', { name: STRINGS.ui.reload });
  expect(document.body).toHaveTextContent(
    new RegExp(`^${STRINGS.ui.crashed}\\s*${STRINGS.ui.reload}$`),
  );
  expect(log.mock.calls.flat()).toContainEqual(expect.objectContaining({ message: 'boom' }));
});
