import { test, expect, type Page } from '@playwright/test';
import { clickView, type NavViewKey } from './nav-helpers';
import { STORAGE_STATES } from './storage-states';

/**
 * AC-853: picking a view in the navigation shows it — in the header on a wide
 * screen, in the tab bar or the header's `Verwaltung` at most 768 px wide.
 * Which entries a role gets: AC-75.
 */

/** Each view, in walking order, and an element only that view has. */
const OWNER_VIEWS: [NavViewKey, string][] = [
  ['kalender', 'calendar-view'],
  ['projekte', 'project-create-button'],
  ['kunden', 'customer-create-button'],
  ['rechnungen', 'invoice-list-view'],
  ['benutzer', 'user-create-button'],
  ['daten', 'daten-view'],
  ['aktivitaet', 'audit-list'],
  ['benachrichtigungen', 'notification-rules-view'],
  ['kanban', 'kanban-board'],
];
const WORKER_VIEWS: [NavViewKey | 'meineProjekte', string][] = [
  ['kanban', 'kanban-board'],
  ['kalender', 'calendar-view'],
  ['meineProjekte', 'my-projects-view'],
];

/** At phone width the primary views are tabs; the others stay in the header. */
async function tapView(page: Page, view: string): Promise<void> {
  await page.getByTestId('mobile-tab-bar').waitFor({ state: 'visible' });
  const tab = page.getByTestId(`tab-bar-${view}`);
  await ((await tab.count()) ? tab.click() : clickView(page, view as NavViewKey));
}

// 769 px: the first width without the tab bar.
for (const width of [769, 1920]) {
  test(`AC-853: at ${width} px the header opens every view`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1024 });
    await page.goto('/kanban');
    for (const [view, content] of OWNER_VIEWS) {
      await clickView(page, view);
      await expect(page.getByTestId(content)).toBeVisible();
    }
  });
}

test.describe('at most 768 px wide', () => {
  test.use({ viewport: { width: 768, height: 1024 } });

  test('AC-853: the navigation opens every view of an owner', async ({ page }) => {
    await page.goto('/kanban');
    for (const [view, content] of OWNER_VIEWS) {
      await tapView(page, view);
      await expect(page.getByTestId(content)).toBeVisible();
    }
  });

  test.describe('worker', () => {
    test.use({ storageState: STORAGE_STATES.worker });

    test('AC-853: the tab bar opens every view of a worker', async ({ page }) => {
      await page.goto('/meine-projekte');
      for (const [view, content] of WORKER_VIEWS) {
        await tapView(page, view);
        await expect(page.getByTestId(content)).toBeVisible();
      }
    });
  });
});
