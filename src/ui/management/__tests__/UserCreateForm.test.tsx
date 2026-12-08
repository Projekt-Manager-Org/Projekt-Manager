/**
 * AC-63: the create form sends the password as typed. Login sends it
 * untrimmed, so a trimmed one would lock out a password with leading or
 * trailing spaces. AC-759: Enter in a single-line field submits the form.
 * The API client is stubbed at the module boundary.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { deferred, expectDialogLocked } from '@/test/dialogInFlight';

const userCreateMock = vi.fn();

vi.mock('@/api/client', () => ({
  userApi: {
    create: (...args: unknown[]) => userCreateMock(...args),
    list: vi.fn().mockResolvedValue({ ok: true, data: { users: [], total: 0 } }),
  },
}));

const { UserCreateForm } = await import('@/ui/management/UserCreateForm');

describe('UserCreateForm', () => {
  beforeEach(() => userCreateMock.mockReset());

  it('AC-63: sends the password with its leading and trailing spaces', async () => {
    userCreateMock.mockResolvedValue({ ok: true, data: {} });
    const user = userEvent.setup();
    render(<UserCreateForm onClose={vi.fn()} />);

    await user.type(screen.getByTestId('user-username-input'), 'neu');
    await user.type(screen.getByTestId('user-displayname-input'), 'Neu');
    await user.type(screen.getByTestId('user-password-input'), ' Lange Passphrase ');
    await user.type(screen.getByTestId('user-password-confirm-input'), ' Lange Passphrase ');
    await user.click(screen.getByTestId('user-role-worker'));
    await user.click(screen.getByTestId('user-submit'));

    expect(userCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({ password: ' Lange Passphrase ' }),
    );
  });

  it('AC-759: Enter in a single-line field submits the form', async () => {
    userCreateMock.mockResolvedValue({ ok: true, data: {} });
    const user = userEvent.setup();
    render(<UserCreateForm onClose={vi.fn()} />);

    await user.click(screen.getByTestId('user-role-worker'));
    await user.type(screen.getByTestId('user-displayname-input'), 'Neu');
    await user.type(screen.getByTestId('user-password-input'), 'geheim');
    await user.type(screen.getByTestId('user-password-confirm-input'), 'geheim');
    await user.type(screen.getByTestId('user-username-input'), 'neu{Enter}');

    expect(userCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({ username: 'neu', displayName: 'Neu', roles: ['worker'] }),
    );
  });

  it('AC-757: locks the form while the create is in flight', async () => {
    const create = deferred<unknown>();
    userCreateMock.mockReturnValue(create.promise);
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<UserCreateForm onClose={onClose} />);

    await user.type(screen.getByTestId('user-username-input'), 'neu');
    await user.type(screen.getByTestId('user-displayname-input'), 'Neu');
    await user.type(screen.getByTestId('user-password-input'), 'geheim');
    await user.type(screen.getByTestId('user-password-confirm-input'), 'geheim');
    await user.click(screen.getByTestId('user-role-worker'));
    await user.click(screen.getByTestId('user-submit'));

    await expectDialogLocked(screen.getByTestId('user-submit').closest('form')!, onClose);

    await act(async () => create.resolve({ ok: true, data: {} }));
  });
});
