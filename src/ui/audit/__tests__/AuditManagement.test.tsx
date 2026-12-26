/** Aktivität view — the text of an empty list (AC-662). */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { AuthUser } from '@/api/client';
import { STRINGS } from '@/config/strings';

vi.mock('@/sse/client', () => ({ onSseEvent: () => () => {} }));

vi.mock('@/api/client', async (importActual) => ({
  ...((await importActual()) as Record<string, unknown>),
  auditApi: { list: () => Promise.resolve({ ok: true, data: { data: [], total: 0 } }) },
  userApi: { list: () => Promise.resolve({ ok: true, data: { users: [] } }) },
}));

const { useAuthStore } = await import('@/state/authStore');
const { AuditManagement } = await import('@/ui/audit/AuditManagement');

beforeEach(() => {
  const user: AuthUser = {
    id: 'u-1',
    username: 'owner',
    displayName: 'Ola Owner',
    roles: ['owner'],
    email: null,
    themePreference: 'system',
    pushMuted: false,
  };
  useAuthStore.setState({ authUser: user, authError: null, sessionChecked: true });
});

afterEach(() => {
  cleanup();
  useAuthStore.setState({ authUser: null, authError: null, sessionChecked: true });
});

it('#1481: with a filter set, an empty list still says that it shows only the own notifications', async () => {
  render(<AuditManagement />);
  fireEvent.change(screen.getByTestId('audit-filter-entity-type'), {
    target: { value: 'customer' },
  });
  expect(await screen.findByText(STRINGS.audit.emptyStateRecipient)).toBeInTheDocument();

  fireEvent.click(screen.getByLabelText(STRINGS.audit.toggleShowAll));
  expect(await screen.findByText(STRINGS.audit.emptyState)).toBeInTheDocument();
});
