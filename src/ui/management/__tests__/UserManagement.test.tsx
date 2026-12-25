/**
 * The user list: who is deactivated (AC-854), and what its panel's `Löschen`
 * does and shows (AC-559, AC-560). <App /> with only `fetch` stubbed.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { openAs, stubServer } from '@/test/stubbedApp';

afterEach(() => vi.unstubAllGlobals());

const row = async (name: string) =>
  (await screen.findByRole('cell', { name })).closest<HTMLElement>('tr')!;

it('AC-854: marks each deactivated user as deactivated, and no active one', async () => {
  stubServer();
  openAs('owner', '/users');

  expect(await row('Name inaktiv')).toHaveTextContent('Deaktiviert');
  expect(await row('Name aktiv')).not.toHaveTextContent('Deaktiviert');
});

describe('deleting a user', () => {
  async function deleteUser(answer: () => Response): Promise<string[]> {
    const changes = stubServer({ write: answer });
    openAs('owner', '/users');
    await userEvent.click(await row('Name aktiv'));
    await userEvent.click(screen.getByTestId('user-delete-button'));
    await userEvent.click(screen.getByTestId('confirm-ok'));
    await waitFor(() => expect(changes).not.toHaveLength(0));
    return changes;
  }

  it('AC-559: Löschen deletes the user', async () => {
    expect(await deleteUser(() => new Response(null, { status: 204 }))).toEqual([
      'DELETE /api/users/aktiv',
    ]);
  });

  it('AC-560: a refusal shows its message', async () => {
    const message = 'Bitte deaktivieren statt löschen.';
    await deleteUser(
      () => new Response(JSON.stringify({ code: 'CONFLICT', message }), { status: 409 }),
    );

    expect(await screen.findByText(message)).toBeInTheDocument();
  });
});
