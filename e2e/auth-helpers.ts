import { expect, type Page } from '@playwright/test';
import fs from 'node:fs';
import { SEED_DEFAULT_PASSWORD } from '../src/test/seedAssumptions.js';

/**
 * Shared auth helpers for the E2E suite.
 *
 * Lives in a plain module (not `auth.setup.ts`) because Playwright rejects
 * test-file → test-file imports — see the note in `storage-states.ts`.
 */

/**
 * Chrome marks localhost cookies Secure (localhost is a "secure context"),
 * but Playwright won't send Secure cookies over plain HTTP when restoring
 * state into a fresh context. Strip the flag so the session cookie survives
 * the handoff into the next context that loads the saved state.
 */
function stripSecureFlag(statePath: string): void {
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  for (const cookie of state.cookies) cookie.secure = false;
  fs.writeFileSync(statePath, JSON.stringify(state));
}

/**
 * Log in as `user` through the UI and save the authenticated context to
 * `statePath`. The role-specific landing testid is the ready signal — see
 * `src/config/routes.ts` for the canonical per-role default: owner/office →
 * `/kanban` (`kanban-board`), worker → `/meine-projekte` (`my-projects-view`),
 * bookkeeper → `/rechnungen` (`invoice-list-view`).
 *
 * Used by `auth.setup.ts` to mint the initial states. It exercises the real
 * login form (and captures localStorage), so it doubles as a per-role login
 * smoke. The 15 s landing wait absorbs vite's cold-start cost on the first
 * navigation of a fresh `reuseExistingServer: false` server.
 */
export async function loginAndSaveState(
  page: Page,
  user: { username: string; displayName: string },
  landingTestId: 'kanban-board' | 'my-projects-view' | 'invoice-list-view',
  statePath: string,
): Promise<void> {
  await page.goto('/');
  await page.getByTestId('login-username').fill(user.username);
  await page.getByTestId('login-password').fill(SEED_DEFAULT_PASSWORD);
  await page.getByTestId('login-submit').click();

  await expect(page.getByTestId(landingTestId)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('user-indicator')).toContainText(user.displayName);

  await page.context().storageState({ path: statePath });
  stripSecureFlag(statePath);
}
