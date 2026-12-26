import { test, expect } from '@playwright/test';
import type { NotificationRule } from '../src/domain/notifications';
import { STORAGE_STATES } from './storage-states';
import { clickView } from './nav-helpers';

/**
 * The saves of the notification settings against the real server: a wrong
 * request here is a valid one too, so only the pair shows it
 * (docs/spec/verification.md §15, legend). The cases are in the component and
 * integration tests.
 */

test.use({ storageState: STORAGE_STATES.owner });

test('AC-860: a rule created and edited in the form is stored as shown', async ({ page }) => {
  const rules = async () =>
    (
      (await (await page.request.get('/api/notification-rules')).json()) as {
        data: NotificationRule[];
      }
    ).data;
  const before = new Set((await rules()).map((rule) => rule.id));
  await page.goto('/');
  await clickView(page, 'benachrichtigungen');

  await page.getByTestId('notification-rule-create-button').click();
  await page.getByLabel('Ereignis').selectOption('Projekt-Statuswechsel zurück');
  await page.getByLabel('Ziel-Status').selectOption('Angebot');
  await page.getByLabel('Buchhalter').check();
  await page.getByLabel('Zugewiesene Mitarbeiter benachrichtigen').check();
  await page.getByRole('button', { name: 'Speichern' }).click();
  await expect(page.getByRole('button', { name: 'Speichern' })).toHaveCount(0);

  const created = (await rules()).find((rule) => !before.has(rule.id))!;
  expect(created).toMatchObject({
    eventClass: 'project.transition_backward',
    stateFilter: 'angebot',
    recipientSpec: { roles: ['bookkeeper'], includeAssignedWorkers: true, userIds: [] },
    enabled: true,
  });

  const row = page.getByTestId(`notification-rule-row-${created.id}`);
  await row.getByRole('button', { name: 'Bearbeiten' }).click();
  await page.getByLabel('Büro').check();
  await page.getByRole('checkbox', { name: 'Aktiv' }).uncheck();
  await page.getByRole('button', { name: 'Speichern' }).click();
  await expect(row).toContainText('Deaktiviert');

  expect((await rules()).find((rule) => rule.id === created.id)).toMatchObject({
    eventClass: 'project.transition_backward',
    stateFilter: 'angebot',
    recipientSpec: { roles: ['bookkeeper', 'office'], includeAssignedWorkers: true, userIds: [] },
    enabled: false,
  });
});

test('AC-658: the mute set in the user menu is still set after a reload', async ({ page }) => {
  const reset = await page.request.patch('/api/auth/me', { data: { pushMuted: false } });
  expect(reset.ok()).toBe(true);
  const mute = page.getByLabel('Stummschalten');
  await page.goto('/');
  await page.getByTestId('user-menu-trigger').click();
  await expect(mute).not.toBeChecked();

  const saved = page.waitForResponse(
    (res) => res.url().endsWith('/api/auth/me') && res.request().method() === 'PATCH',
  );
  await mute.check();
  expect((await saved).ok()).toBe(true);
  await page.reload();

  await page.getByTestId('user-menu-trigger').click();
  await expect(mute).toBeChecked();
});
