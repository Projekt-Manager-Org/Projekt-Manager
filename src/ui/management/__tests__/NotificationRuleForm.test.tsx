/**
 * AC-757: the notification rule form is locked while its save is in flight,
 * the user picker's suggestions and chips included.
 * A retry from the same form carries the same client-supplied id
 * (ARCHITECTURE.md).
 * #1456: Enter in the user search does not save the rule.
 * #1457: Escape with user suggestions open closes only them.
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

  // ARCHITECTURE.md: a create form holds its id for its lifetime.
  it('a retry from the same form sends the same id', async () => {
    ruleCreateMock.mockReset();
    ruleCreateMock
      .mockResolvedValueOnce({
        ok: false,
        error: { code: 'NETWORK_ERROR', message: 'Netzwerkfehler' },
        category: 'network',
        sessionExpired: false,
      })
      .mockResolvedValueOnce({ ok: true, data: {} });
    const user = userEvent.setup();
    render(<NotificationRuleForm rule={null} onClose={vi.fn()} onSaved={vi.fn()} />);
    await user.type(screen.getByTestId('notification-rule-user-search'), 'an');
    await user.click(await screen.findByTestId('notification-rule-user-suggestion-u-1'));
    const submit = screen.getByTestId('notification-rule-submit');

    await user.click(submit);
    await waitFor(() => expect(ruleCreateMock).toHaveBeenCalledTimes(1));
    await user.click(submit);
    await waitFor(() => expect(ruleCreateMock).toHaveBeenCalledTimes(2));

    const [[first], [second]] = ruleCreateMock.mock.calls as Array<[{ id?: string }]>;
    expect(first.id).toBeTruthy();
    expect(second.id).toBe(first.id);
  });

  it('Enter in the user search does not save the rule (#1456)', async () => {
    ruleCreateMock.mockReset();
    const user = userEvent.setup();
    render(<NotificationRuleForm rule={null} onClose={vi.fn()} onSaved={vi.fn()} />);
    await user.click(screen.getByTestId('notification-rule-role-owner'));

    await user.type(screen.getByTestId('notification-rule-user-search'), 'an{Enter}');

    expect(ruleCreateMock).not.toHaveBeenCalled();
  });

  it('Escape closes the user suggestions and keeps the form (AC-856, #1457)', async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<NotificationRuleForm rule={null} onClose={onClose} onSaved={vi.fn()} />);
    await user.type(screen.getByTestId('notification-rule-user-search'), 'an');
    await screen.findByTestId('notification-rule-user-suggestion-u-1');

    await user.keyboard('{Escape}');

    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });
});
