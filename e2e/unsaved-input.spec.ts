import { test, expect, type Page } from '@playwright/test';
import { STRINGS } from '../src/config/strings';
import { seededProject } from './seeded-project';

/**
 * What only a real browser shows of leaving with unsaved input: its Back
 * button and its own question before a reload. Which input counts:
 * `src/ui/__tests__/dialogs.test.tsx`, `src/ui/__tests__/unsavedInput.test.tsx`.
 * Stores nothing.
 */

/** Reloads; returns whether the browser asked. A question is declined. */
async function reloadAsks(page: Page): Promise<boolean> {
  const asked = page.waitForEvent('dialog').then(async (dialog) => {
    expect(dialog.type()).toBe('beforeunload');
    await dialog.dismiss();
    return true;
  });
  // A declined reload never settles, so the first of both decides.
  const reloaded = page.reload().then(
    () => false,
    () => asked,
  );
  return Promise.race([asked, reloaded]);
}

test('AC-877: a declined Back keeps the address, the view and the input', async ({ page }) => {
  await page.goto('/kanban');
  await page.getByTestId('view-toggle-kunden').click();
  await page.getByTestId('customer-create-button').click();
  const name = page.getByTestId('customer-name-input');
  await name.fill('Neuer Kunde');
  const question = page.getByText(STRINGS.ui.discardInputConfirm);

  // Twice: the first question must not use up the history entry.
  for (const _ of [1, 2]) {
    await page.goBack();
    await expect(question).toBeVisible();
    await page.getByTestId('confirm-cancel').click();
    await expect(question).toBeHidden();
    await expect(page).toHaveURL(/\/customers$/);
    await expect(page.getByTestId('view-toggle-kunden')).toBeVisible();
    await expect(name).toHaveValue('Neuer Kunde');
  }

  await page.goBack();
  await page.getByTestId('confirm-ok').click();
  await expect(page).toHaveURL(/\/kanban$/);
  await expect(page.getByTestId('kanban-board')).toBeVisible();
  await expect(name).toBeHidden();
});

test('AC-879: a reload asks while a form holds unsaved input', async ({ page }) => {
  await page.goto('/customers');
  await page.getByTestId('customer-create-button').click();
  const name = page.getByTestId('customer-name-input');
  await name.pressSequentially('X');

  expect(await reloadAsks(page)).toBe(true);
  await expect(name).toHaveValue('X');

  await name.press('Backspace');
  expect(await reloadAsks(page)).toBe(false);
});

test('AC-879: a reload asks while a field that saves when left holds typed text', async ({
  page,
  request,
}) => {
  await page.goto(`/projects/${(await seededProject(request)).id}`);
  const title = page.getByTestId('project-title-edit');
  const stored = await title.inputValue();
  await title.press('End');
  await title.press('x');

  expect(await reloadAsks(page)).toBe(true);
  await expect(title).toHaveValue(`${stored}x`);

  await title.press('Backspace');
  expect(await reloadAsks(page)).toBe(false);
  await expect(title).toHaveValue(stored);
});
