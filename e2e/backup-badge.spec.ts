import { test, expect } from '@playwright/test';
import { STORAGE_STATES } from './storage-states';

/**
 * AC-612: the backup badge is on every view. Who sees it:
 * `signedOut.test.tsx`. Which state it shows and what that looks like:
 * `backupBadge.test.ts`, `BackupBadge.test.tsx`.
 */

test.use({ storageState: STORAGE_STATES.owner });

test('AC-612: the backup badge stays when the owner changes the view', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('backup-badge')).toBeVisible();

  await page.getByTestId('view-toggle-kunden').click();
  await page.getByTestId('customer-table').waitFor();
  await expect(page.getByTestId('backup-badge')).toBeVisible();
});
