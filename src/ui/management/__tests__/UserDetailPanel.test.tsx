/**
 * AC-856: Escape in the open reset closes the reset, not the panel.
 * AC-553, AC-754: the panel sends an edited field, and shows the stored value
 * again if the save fails.
 * AC-757: the reset dialog is locked while the reset is in flight, and the
 * panel cannot be closed under it.
 * AC-874: the panel is locked while the number of assigned projects loads;
 * without it, no confirmation opens.
 * The API client is stubbed at the module boundary; real stores run.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { deferred, expectDialogLocked } from '@/test/dialogInFlight';
import type { User } from '@/domain/types';
import { STRINGS } from '@/config/strings';

const resetPasswordMock = vi.fn();
const updateMock = vi.fn();
const getMock = vi.fn();

vi.mock('@/api/client', () => ({
  userApi: {
    resetPassword: (...args: unknown[]) => resetPasswordMock(...args),
    update: (...args: unknown[]) => updateMock(...args),
    get: (...args: unknown[]) => getMock(...args),
  },
}));

const { UserDetailPanel } = await import('@/ui/management/UserDetailPanel');
const { useAuthStore } = await import('@/state/authStore');
const { useConfirmStore } = await import('@/state/confirmStore');
const { useUIStore } = await import('@/state/uiStore');

const target: User = {
  id: 'u-2',
  username: 'monteur',
  displayName: 'Monteur',
  roles: ['worker'],
  email: 'alt@firma.de',
  active: true,
  themePreference: 'system',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  lastLoginAt: null,
  createdBy: null,
  updatedBy: null,
};

beforeEach(() => {
  resetPasswordMock.mockReset();
  updateMock.mockReset();
  getMock.mockReset();
  useUIStore.setState({ activeView: 'benutzer' });
  useAuthStore.setState({
    authUser: {
      id: 'u-1',
      username: 'owner',
      displayName: 'Owner',
      roles: ['owner'],
      email: null,
      themePreference: 'system',
      pushMuted: false,
    },
    authError: null,
    sessionChecked: true,
  });
});

describe('UserDetailPanel', () => {
  const SAVE_FAILED = {
    ok: false,
    error: { code: 'NETWORK_ERROR', message: 'Speichern fehlgeschlagen' },
    category: 'network',
    sessionExpired: false,
  };

  it.each([
    { field: 'displayName', testId: 'user-panel-displayname-input', stored: 'Monteur' },
    { field: 'email', testId: 'user-email-input', stored: 'alt@firma.de' },
  ])(
    'AC-553, AC-754: sends the edited $field; a failed save shows the stored one',
    async ({ field, testId, stored }) => {
      updateMock.mockResolvedValue(SAVE_FAILED);
      const user = userEvent.setup();
      render(<UserDetailPanel user={target} onClose={vi.fn()} />);

      const input = screen.getByTestId(testId);
      await user.clear(input);
      await user.type(input, 'neu@firma.de');
      await user.tab();

      expect(updateMock).toHaveBeenCalledExactlyOnceWith('u-2', { [field]: 'neu@firma.de' });
      expect(await screen.findByText('Speichern fehlgeschlagen')).toBeInTheDocument();
      expect(input).toHaveValue(stored);
    },
  );

  it('AC-553, AC-754: sends the picked roles; a failed save shows the stored ones', async () => {
    updateMock.mockResolvedValue(SAVE_FAILED);
    const user = userEvent.setup();
    render(<UserDetailPanel user={target} onClose={vi.fn()} />);

    await user.click(screen.getByTestId('user-panel-role-office'));

    expect(updateMock).toHaveBeenCalledExactlyOnceWith('u-2', { roles: ['worker', 'office'] });
    expect(await screen.findByText('Speichern fehlgeschlagen')).toBeInTheDocument();
    expect(screen.getByTestId('user-panel-role-office')).not.toBeChecked();
    expect(screen.getByTestId('user-panel-role-worker')).toBeChecked();
  });

  it('AC-874, AC-755: if the assignments cannot be loaded, shows the error and asks nothing', async () => {
    getMock.mockResolvedValue({
      ok: false,
      error: { code: 'SERVER_ERROR', message: 'Laden fehlgeschlagen' },
      category: 'server_error',
      sessionExpired: false,
    });
    render(<UserDetailPanel user={target} onClose={vi.fn()} />);

    await userEvent.click(screen.getByTestId('user-delete-button'));

    expect(await screen.findByText('Laden fehlgeschlagen')).toBeInTheDocument();
    expect(useConfirmStore.getState().isOpen).toBe(false);
  });

  // Closed meanwhile, the question would open over another user's panel.
  it('AC-874: locks the panel while the assignments load, then asks', async () => {
    const load = deferred<unknown>();
    getMock.mockReturnValue(load.promise);
    const onClose = vi.fn();
    render(<UserDetailPanel user={target} onClose={onClose} />);

    await userEvent.click(screen.getByTestId('user-delete-button'));

    const panel = screen.getByRole('heading', { name: 'Monteur' }).parentElement!;
    await expectDialogLocked(panel, onClose);

    await act(async () => load.resolve({ ok: true, data: { assignedProjectCount: 0 } }));
    expect(useConfirmStore.getState().message).toBe('Monteur wirklich löschen?');
    await act(async () => useConfirmStore.getState().resolve(false));
  });

  it('AC-856: Escape in the open reset closes the reset, not the panel', async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<UserDetailPanel user={target} onClose={onClose} />);

    await user.click(screen.getByTestId('user-reset-pw-button'));
    await user.keyboard('{Escape}');

    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByTestId('user-reset-pw-input')).not.toBeInTheDocument();
  });

  it('AC-757: locks the reset dialog while the reset is in flight', async () => {
    const reset = deferred<unknown>();
    resetPasswordMock.mockReturnValue(reset.promise);
    getMock.mockResolvedValue({ ok: true, data: { assignedProjectCount: 0 } });
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<UserDetailPanel user={target} onClose={onClose} />);

    await user.click(screen.getByTestId('user-reset-pw-button'));
    await user.type(screen.getByTestId('user-reset-pw-input'), 'neu-geheim');
    await user.type(screen.getByTestId('user-reset-pw-confirm'), 'neu-geheim{Enter}');

    await expectDialogLocked(screen.getByTestId('user-reset-pw-input').closest('form')!, onClose);
    // Closing the panel closes the reset with it: directly, or once a
    // deactivation or deletion is confirmed.
    const confirm = () => act(async () => useConfirmStore.getState().resolve(true));
    await user.click(screen.getByRole('button', { name: STRINGS.ui.close }));
    await user.click(screen.getByTestId('user-deactivate-button'));
    await confirm();
    await user.click(screen.getByTestId('user-delete-button'));
    await confirm();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('user-reset-pw-input')).toBeInTheDocument();

    await act(async () => reset.resolve({ ok: true, data: { success: true } }));
  });
});
