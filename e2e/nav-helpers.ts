import { type Page } from '@playwright/test';

/**
 * Nav-affordance helpers that abstract over the header's primary/
 * secondary layout.
 *
 * The header partitions views into a primary row and a "Verwaltung"
 * (admin) dropdown (see src/ui/layout/Header.tsx). For roles with ≥2
 * secondary views the menu is rendered; otherwise the view buttons sit
 * inline. `clickView` lets specs express intent — "click the Benutzer
 * tab" — without caring which bucket the route lands in for the current
 * role.
 *
 * Test IDs (`view-toggle-<view>`) are shared across both renderings, so
 * a visibility check after opening the menu works uniformly.
 */

export type NavViewKey =
  | 'kanban'
  | 'kalender'
  | 'projekte'
  | 'kunden'
  | 'rechnungen'
  | 'benutzer'
  | 'daten'
  | 'aktivitaet'
  | 'benachrichtigungen';

/**
 * Wait until the header has finished rendering. Counts taken before
 * this point race the initial paint and return 0 for segments that
 * will appear a tick later — which then misroutes
 * `clickView` into the admin-menu branch.
 */
async function waitForHeader(page: Page): Promise<void> {
  await page.getByTestId('header').waitFor({ state: 'visible' });
}

/**
 * Click a view nav entry. If the header has a "Verwaltung" admin menu
 * and the target view lives inside it, the menu is opened first. Otherwise
 * the inline tab is clicked directly.
 */
export async function clickView(page: Page, view: NavViewKey): Promise<void> {
  await waitForHeader(page);
  const inline = page.getByTestId(`view-toggle-${view}`);
  if (await inline.count()) {
    await inline.click();
    return;
  }
  const adminTrigger = page.getByTestId('nav-admin-trigger');
  await adminTrigger.click();
  await page.getByTestId(`view-toggle-${view}`).click();
}
