/**
 * The user list: who is deactivated (AC-854), and what its panel sends: an edit
 * (AC-553), a password reset (AC-556), `Löschen` (AC-559, AC-560);
 * and what it asks before deleting (AC-874). <App /> with only `fetch` stubbed.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { openAs, stubServer } from '@/test/stubbedApp';

afterEach(() => vi.unstubAllGlobals());

const row = async (name: string) =>
  (await screen.findByRole('cell', { name })).closest<HTMLElement>('tr')!;

/** The body of the last request. */
const lastBody = () => JSON.parse(vi.mocked(fetch).mock.lastCall![1]!.body as string) as unknown;

it('AC-854: marks each deactivated user as deactivated, and no active one', async () => {
  stubServer();
  openAs('owner', '/users');

  expect(await row('Name inaktiv')).toHaveTextContent('Deaktiviert');
  expect(await row('Name aktiv')).not.toHaveTextContent('Deaktiviert');
});

it.each<{ edit: string; act: () => Promise<void>; sent: Record<string, unknown> }>([
  {
    edit: 'an edited display name',
    act: () => userEvent.type(screen.getByTestId('user-panel-displayname-input'), ' neu'),
    sent: { displayName: 'Name aktiv neu' },
  },
  {
    edit: 'an edited email',
    act: () => userEvent.type(screen.getByTestId('user-email-input'), '.org'),
    sent: { email: 'aktiv@firma.de.org' },
  },
  {
    edit: 'a cleared email',
    act: () => userEvent.clear(screen.getByTestId('user-email-input')),
    sent: { email: null },
  },
  {
    edit: 'an added role',
    act: () => userEvent.click(screen.getByTestId('user-panel-role-bookkeeper')),
    sent: { roles: ['worker', 'office', 'bookkeeper'] },
  },
  {
    edit: 'a removed role',
    act: () => userEvent.click(screen.getByTestId('user-panel-role-office')),
    sent: { roles: ['worker'] },
  },
])('AC-553: $edit is sent', async ({ act, sent }) => {
  const changes = stubServer();
  openAs('owner', '/users');
  await userEvent.click(await row('Name aktiv'));

  await act();
  await userEvent.tab();

  expect(changes).toEqual(['PATCH /api/users/aktiv']);
  expect(lastBody()).toEqual(sent);
});

it('AC-556: a password reset sends the typed password', async () => {
  const changes = stubServer();
  openAs('owner', '/users');
  await userEvent.click(await row('Name aktiv'));
  await userEvent.click(screen.getByTestId('user-reset-pw-button'));

  await userEvent.type(screen.getByTestId('user-reset-pw-input'), ' Lange Passphrase ');
  await userEvent.type(screen.getByTestId('user-reset-pw-confirm'), ' Lange Passphrase ');
  await userEvent.click(screen.getByTestId('user-reset-pw-submit'));

  expect(changes).toEqual(['POST /api/users/aktiv/reset-password']);
  expect(lastBody()).toEqual({ newPassword: ' Lange Passphrase ' });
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

  /** Clicks Löschen; the server knows `assignedProjectCount`. */
  async function question(assignedProjectCount: number): Promise<HTMLElement> {
    stubServer({ answers: { '/api/users/aktiv': { assignedProjectCount } } });
    openAs('owner', '/users');
    await userEvent.click(await row('Name aktiv'));
    await userEvent.click(screen.getByTestId('user-delete-button'));
    return screen.findByTestId('confirm-dialog');
  }

  it.each([
    [1, 'Die Zuordnung zu 1 Projekt wird dabei endgültig gelöscht', 'bleibt sie erhalten'],
    [4, 'Die Zuordnungen zu 4 Projekten werden dabei endgültig gelöscht', 'bleiben sie erhalten'],
  ])(
    'AC-874: the confirmation warns about %d assignments and points to deactivation',
    async (count, warning, kept) => {
      const dialog = await question(count);

      expect(dialog).toHaveTextContent('Name aktiv wirklich löschen?');
      expect(dialog).toHaveTextContent(warning);
      expect(dialog).toHaveTextContent(`Beim Deaktivieren ${kept}`);
    },
  );

  it('AC-874: without assignments the confirmation does not warn', async () => {
    const dialog = await question(0);

    expect(dialog).toHaveTextContent('Name aktiv wirklich löschen?');
    expect(dialog).not.toHaveTextContent('Zuordnung');
  });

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
