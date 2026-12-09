/**
 * AC-757: the password change dialog is locked while its change is in flight.
 * The API client is stubbed at the module boundary.
 */

import { describe, it, expect, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { deferred, expectDialogLocked } from '@/test/dialogInFlight';

const changePasswordMock = vi.fn();

vi.mock('@/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/client')>()),
  authApi: { changePassword: (...args: unknown[]) => changePasswordMock(...args) },
}));

const { PasswordChangeModal } = await import('@/ui/layout/PasswordChangeModal');

describe('PasswordChangeModal', () => {
  it('AC-757: locks the dialog while the change is in flight', async () => {
    const change = deferred<unknown>();
    changePasswordMock.mockReturnValue(change.promise);
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<PasswordChangeModal onClose={onClose} />);

    await user.type(screen.getByTestId('pw-change-current'), 'alt-geheim');
    await user.type(screen.getByTestId('pw-change-new'), 'neu-geheim');
    await user.type(screen.getByTestId('pw-change-confirm'), 'neu-geheim');
    await user.click(screen.getByTestId('pw-change-submit'));
    await waitFor(() => expect(changePasswordMock).toHaveBeenCalledTimes(1));

    await expectDialogLocked(screen.getByTestId('pw-change-submit').closest('form')!, onClose);

    await act(async () => change.resolve({ ok: true, data: {} }));
  });
});
