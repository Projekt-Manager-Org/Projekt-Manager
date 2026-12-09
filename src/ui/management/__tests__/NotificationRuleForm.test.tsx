/**
 * AC-757: the notification rule form is locked while its save is in flight,
 * the user picker's suggestions and chips included.
 * The API client is stubbed at the module boundary; real stores run.
 */

import { describe, it, expect, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { deferred, expectDialogLocked } from '@/test/dialogInFlight';

const ruleCreateMock = vi.fn();

vi.mock('@/api/client', () => ({
  notificationRuleApi: {
    create: (...args: unknown[]) => ruleCreateMock(...args),
    list: vi.fn().mockResolvedValue({ ok: true, data: { data: [] } }),
  },
  userApi: {
    list: vi.fn().mockResolvedValue({
      ok: true,
      data: {
        users: [
          { id: 'u-1', username: 'anna', displayName: 'Anna', active: true },
          { id: 'u-2', username: 'anton', displayName: 'Anton', active: true },
        ],
        total: 2,
      },
    }),
  },
}));

const { NotificationRuleForm } = await import('@/ui/management/NotificationRuleForm');

describe('NotificationRuleForm', () => {
  it('AC-757: locks the form while the create is in flight', async () => {
    const create = deferred<unknown>();
    ruleCreateMock.mockReturnValue(create.promise);
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<NotificationRuleForm rule={null} onClose={onClose} onSaved={vi.fn()} />);

    const search = screen.getByTestId('notification-rule-user-search');
    await user.type(search, 'an');
    await user.click(await screen.findByTestId('notification-rule-user-suggestion-u-1'));
    // A chip for Anna, and a suggestion for Anton, are on screen at submit.
    await user.type(search, 'an');
    await screen.findByTestId('notification-rule-user-suggestion-u-2');
    await user.click(screen.getByTestId('notification-rule-submit'));
    await waitFor(() => expect(ruleCreateMock).toHaveBeenCalledTimes(1));

    await expectDialogLocked(
      screen.getByTestId('notification-rule-submit').closest('form')!,
      onClose,
    );

    await act(async () => create.resolve({ ok: true, data: {} }));
  });
});
