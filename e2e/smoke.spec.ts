import { test, expect } from '@playwright/test';

/**
 * E2E Smoke Test — minimal boot-and-round-trip check
 *
 * Answers a single question: does the app boot, can a seeded user log in,
 * see the main view, and log out again? If this fails, the deployment is
 * broken. Extended integration scenarios (filters, transitions, calendar,
 * date editing, session persistence, back-button protection, etc.) live in
 * kanban-flows.spec.ts so a smoke failure points at one thing, not thirteen.
 *
 * Seed data assumptions:
 *   - User: inhaber / changeme (Thomas Berger, admin/owner)
 */
test('app boots, seeded user can log in and log out', async ({ page }) => {
  // ── Step 1: App loads — login screen is displayed ──
  await page.goto('/');
  const loginForm = page.getByTestId('login-form');
  await expect(loginForm).toBeVisible();
  await expect(page.getByTestId('login-username')).toBeVisible();
  await expect(page.getByTestId('login-password')).toBeVisible();
  await expect(page.getByTestId('login-submit')).toBeVisible();

  // No project data should be visible before login
  await expect(page.getByTestId('kanban-board')).not.toBeVisible();

  // ── Step 2: User enters credentials and logs in — Kanban view renders ──
  await test.step('AC-566 valid credentials sign in and show the landing view', async () => {
    await page.getByTestId('login-username').fill('inhaber');
    await page.getByTestId('login-password').fill('changeme');
    await page.getByTestId('login-submit').click();

    await expect(page.getByTestId('kanban-board')).toBeVisible();
  });

  // ── Step 3: User clicks "Abmelden" — login screen appears ──
  await page.getByTestId('user-indicator').click();
  await page.getByTestId('logout-button').click();

  await expect(page.getByTestId('login-form')).toBeVisible();
  await expect(page.getByTestId('kanban-board')).not.toBeVisible();
});
