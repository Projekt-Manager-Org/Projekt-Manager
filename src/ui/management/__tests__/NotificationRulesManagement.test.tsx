/**
 * The notification rules view with its form (ui/management.md §8.14). The API
 * client is stubbed at the module boundary; real stores run.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { NotificationRule, NotificationRuleInput } from '@/domain/notifications';
import { STRINGS } from '@/config/strings';

/** The rules the stubbed server holds. */
let stored: NotificationRule[];
const ruleApi = {
  list: vi.fn(async () => ({ ok: true, data: { data: [...stored], total: stored.length } })),
  create: vi.fn(),
  update: vi.fn(async (id: string, input: NotificationRuleInput) => {
    stored = stored.map((r) => (r.id === id ? { ...r, ...input } : r));
    return { ok: true, data: stored.find((r) => r.id === id) };
  }),
  delete: vi.fn(async (id: string) => {
    stored = stored.filter((r) => r.id !== id);
    return { ok: true, data: null };
  }),
};
const USERS = [
  { id: 'u-1', username: 'anna', displayName: 'Anna', active: true },
  { id: 'u-2', username: 'ben', displayName: 'Ben', active: true },
];

vi.mock('@/api/client', () => ({
  notificationRuleApi: ruleApi,
  userApi: { list: async () => ({ ok: true, data: { users: USERS, total: USERS.length } }) },
}));

const { NotificationRulesManagement } = await import('../NotificationRulesManagement');
const { ConfirmDialog } = await import('@/ui/common/ConfirmDialog');
const { useAuthStore } = await import('@/state/authStore');

const FULL: NotificationRuleInput = {
  eventClass: 'project.transition_backward',
  stateFilter: 'angebot',
  recipientSpec: {
    roles: ['owner', 'bookkeeper'],
    includeAssignedWorkers: true,
    userIds: ['u-1', 'u-2'],
  },
  enabled: false,
};
const STORAGE: NotificationRuleInput = {
  eventClass: 'disk.threshold_reached',
  stateFilter: null,
  recipientSpec: { roles: ['office'], includeAssignedWorkers: false, userIds: [] },
  enabled: true,
};
const FULL_ROW = [
  'Projekt-Statuswechsel zurück',
  'Angebot',
  'Rollen: Inhaber, Buchhalter · Zugewiesene Mitarbeiter · 2 Benutzer',
  'Deaktiviert',
];
const FULL_FORM = {
  eventClass: 'Projekt-Statuswechsel zurück',
  zielStatus: 'Angebot',
  ticked: ['Inhaber', 'Buchhalter', 'Zugewiesene Mitarbeiter benachrichtigen'],
  users: ['Anna (anna)', 'Ben (ben)'],
};
const STORAGE_ROW = ['Speichergrenze erreicht', '—', 'Rollen: Büro', 'Aktiv'];

const storedAs = (id: string, input: NotificationRuleInput): NotificationRule => ({
  ...input,
  id,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
  createdBy: null,
  updatedBy: null,
});

beforeEach(() => {
  vi.clearAllMocks();
  stored = [];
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
    sessionChecked: true,
  });
});

/** Opens the view on `rules`, stored as r-1, r-2, … */
async function openView(...rules: NotificationRuleInput[]): Promise<void> {
  stored = rules.map((input, i) => storedAs(`r-${i + 1}`, input));
  render(
    <>
      <NotificationRulesManagement />
      <ConfirmDialog />
    </>,
  );
  await waitFor(() => expect(rows()).toHaveLength(rules.length));
}

/** The list as shown, without the Aktionen column. */
const rows = () =>
  screen.queryAllByTestId(/^notification-rule-row-/).map((row) =>
    within(row)
      .getAllByRole('cell')
      .slice(0, 4)
      .map((cell) => cell.textContent),
  );

const eventClass = () => screen.getByRole('combobox', { name: 'Ereignis *' });
const zielStatus = () => screen.queryByRole('combobox', { name: 'Ziel-Status' });
const box = (name: string) => screen.getByRole('checkbox', { name });
const assignedWorkers = () => box('Zugewiesene Mitarbeiter benachrichtigen');
/** What the open form shows. */
const form = () => ({
  eventClass: within(eventClass()).getByRole('option', { selected: true }).textContent,
  zielStatus: within(zielStatus()!).getByRole('option', { selected: true }).textContent,
  ticked: screen
    .getAllByRole('checkbox', { checked: true })
    .map((checkbox) => checkbox.closest('label')!.textContent),
  users: chips(),
});
const chips = () =>
  screen
    .queryAllByTestId(/^notification-rule-user-chip-remove-/)
    .map((remove) => remove.previousElementSibling!.textContent);
const edit = (row: number) =>
  userEvent.click(screen.getAllByRole('button', { name: 'Bearbeiten' })[row]!);

/** Saves the form and waits until it closed. */
async function save(): Promise<void> {
  await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
  await waitFor(() =>
    expect(screen.queryByRole('button', { name: 'Speichern' })).not.toBeInTheDocument(),
  );
}

describe('AC-860: the list and the form show a rule as it is stored, and the form stores what it shows', () => {
  it('the list shows each rule', async () => {
    await openView(FULL, STORAGE);

    expect(rows()).toEqual([FULL_ROW, STORAGE_ROW]);
  });

  it('a new rule is sent with every field the user set, and appears in the list', async () => {
    ruleApi.create.mockImplementation(async (input: NotificationRuleInput & { id: string }) => {
      stored = [...stored, storedAs(input.id, input)];
      return { ok: true, data: stored.at(-1) };
    });
    await openView();
    await userEvent.click(screen.getByRole('button', { name: 'Regel erstellen' }));

    await userEvent.selectOptions(eventClass(), 'Projekt-Statuswechsel zurück');
    await userEvent.selectOptions(zielStatus()!, 'Angebot');
    await userEvent.click(box('Inhaber'));
    await userEvent.click(box('Buchhalter'));
    await userEvent.click(assignedWorkers());
    for (const name of ['anna', 'Ben']) {
      await userEvent.type(screen.getByRole('searchbox'), name);
      await userEvent.click(await screen.findByRole('button', { name: new RegExp(name, 'i') }));
    }
    await userEvent.click(box('Aktiv'));
    await save();

    expect(ruleApi.create).toHaveBeenCalledExactlyOnceWith({ ...FULL, id: expect.any(String) });
    expect(rows()).toEqual([FULL_ROW]);
  });

  it('a rule opened and saved without a change is sent as it was stored', async () => {
    await openView(STORAGE, FULL);

    await edit(1);
    expect(form()).toEqual(FULL_FORM);
    await save();

    expect(ruleApi.update).toHaveBeenCalledExactlyOnceWith('r-2', FULL);
  });

  it('an edit is sent and shown in its row', async () => {
    await openView(FULL, STORAGE);

    await edit(0);
    await userEvent.click(screen.getByTestId('notification-rule-user-chip-remove-u-1'));
    expect(chips()).toHaveLength(1);
    await userEvent.click(box('Buchhalter'));
    await userEvent.selectOptions(zielStatus()!, 'Beliebig');
    await userEvent.click(box('Aktiv'));
    await save();

    expect(ruleApi.update).toHaveBeenCalledExactlyOnceWith('r-1', {
      ...FULL,
      stateFilter: null,
      recipientSpec: { roles: ['owner'], includeAssignedWorkers: true, userIds: ['u-2'] },
      enabled: true,
    });
    expect(rows()).toEqual([
      [
        'Projekt-Statuswechsel zurück',
        '—',
        'Rollen: Inhaber · Zugewiesene Mitarbeiter · 1 Benutzer',
        'Aktiv',
      ],
      STORAGE_ROW,
    ]);
  });

  it('a field the new event class does not admit is neither shown nor sent', async () => {
    await openView(FULL);
    await edit(0);

    await userEvent.selectOptions(eventClass(), 'Projekt archiviert');
    expect(zielStatus()).not.toBeInTheDocument();
    expect(assignedWorkers()).toBeEnabled();
    expect(assignedWorkers()).toBeChecked();

    await userEvent.selectOptions(eventClass(), 'Backup-Warnung');
    expect(zielStatus()).not.toBeInTheDocument();
    expect(assignedWorkers()).toBeDisabled();
    expect(assignedWorkers()).not.toBeChecked();
    await save();

    expect(ruleApi.update).toHaveBeenCalledExactlyOnceWith('r-1', {
      ...FULL,
      eventClass: 'backup.failed',
      stateFilter: null,
      recipientSpec: { ...FULL.recipientSpec, includeAssignedWorkers: false },
    });
  });

  it('a rule leaves the list once its deletion is confirmed', async () => {
    await openView(FULL, STORAGE);

    await userEvent.click(screen.getAllByRole('button', { name: 'Löschen' })[1]!);
    await userEvent.click(await screen.findByTestId('confirm-cancel'));
    await userEvent.click(screen.getAllByRole('button', { name: 'Löschen' })[0]!);
    await userEvent.click(await screen.findByTestId('confirm-ok'));

    await waitFor(() => expect(rows()).toEqual([STORAGE_ROW]));
    expect(ruleApi.delete).toHaveBeenCalledExactlyOnceWith('r-1');
  });
});

it('AC-762, AC-755: a create refused as an idempotency conflict closes the form and shows the current list with the message', async () => {
  const CONFLICT = STRINGS.errors.idempotencyConflict;
  ruleApi.create.mockResolvedValue({
    ok: false,
    error: { code: 'IDEMPOTENCY_CONFLICT', message: CONFLICT },
    category: 'server_error',
    sessionExpired: false,
  });
  await openView();
  await userEvent.click(screen.getByRole('button', { name: 'Regel erstellen' }));
  await userEvent.click(box('Inhaber'));
  // The stored rule appears only through the refresh after the conflict.
  stored = [storedAs('r-1', STORAGE)];

  await save();

  expect(rows()).toEqual([STORAGE_ROW]);
  expect(screen.getByText(CONFLICT)).toBeInTheDocument();
});
