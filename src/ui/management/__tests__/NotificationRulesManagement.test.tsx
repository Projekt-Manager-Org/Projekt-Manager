/**
 * AC-762: a new rule refused as an idempotency conflict closes the form and
 * refreshes the rule list, which shows the message (AC-755).
 * The API client is stubbed at the module boundary; real stores run.
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { NotificationRule } from '@/domain/notifications';
import { STRINGS } from '@/config/strings';

const ruleCreateMock = vi.fn();
const ruleListMock = vi.fn();

vi.mock('@/api/client', () => ({
  notificationRuleApi: {
    create: (...args: unknown[]) => ruleCreateMock(...args),
    list: (...args: unknown[]) => ruleListMock(...args),
  },
  userApi: {
    list: vi.fn().mockResolvedValue({
      ok: true,
      data: {
        users: [{ id: 'u-1', username: 'anna', displayName: 'Anna', active: true }],
        total: 1,
      },
    }),
  },
}));

const { NotificationRulesManagement } = await import('@/ui/management/NotificationRulesManagement');
const { useAuthStore } = await import('@/state/authStore');

const CONFLICT = STRINGS.errors.idempotencyConflict;

const STORED: NotificationRule = {
  id: 'r-1',
  eventClass: 'backup.failed',
  stateFilter: null,
  recipientSpec: { roles: [], includeAssignedWorkers: false, userIds: ['u-1'] },
  enabled: true,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
  createdBy: null,
  updatedBy: null,
};

describe('NotificationRulesManagement', () => {
  it('AC-762, AC-755: a create refused as an idempotency conflict closes the form and shows the current list with the message', async () => {
    useAuthStore.setState({
      authUser: {
        id: 'u-0',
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
    ruleListMock.mockResolvedValue({ ok: true, data: { data: [], total: 0 } });
    ruleCreateMock.mockResolvedValue({
      ok: false,
      error: { code: 'IDEMPOTENCY_CONFLICT', message: CONFLICT },
      category: 'server_error',
      sessionExpired: false,
    });
    const user = userEvent.setup();
    render(<NotificationRulesManagement />);

    await user.click(screen.getByTestId('notification-rule-create-button'));
    await user.type(screen.getByTestId('notification-rule-user-search'), 'an');
    await user.click(await screen.findByTestId('notification-rule-user-suggestion-u-1'));
    // The stored rule appears only through the refresh after the conflict.
    ruleListMock.mockResolvedValue({ ok: true, data: { data: [STORED], total: 1 } });
    await user.click(screen.getByTestId('notification-rule-submit'));

    expect(await screen.findByTestId('notification-rule-row-r-1')).toBeInTheDocument();
    expect(screen.queryByTestId('notification-rule-submit')).not.toBeInTheDocument();
    expect(screen.getByText(CONFLICT)).toBeInTheDocument();
  });
});
