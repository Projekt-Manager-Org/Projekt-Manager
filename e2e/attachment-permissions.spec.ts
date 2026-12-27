import { test, expect } from '@playwright/test';
import { seededProject } from './seeded-project';
import { STORAGE_STATES } from './storage-states';

/**
 * The bookkeeper reads the Project Detail Page (unscoped `attachment:read`,
 * api.md §14.3). Server-layer contracts live in `src/server/__tests__/`.
 *
 * Runs under `chromium` (read-only): it only asserts visibility.
 */

test.describe('bookkeeper on the Project Detail Page', () => {
  test.use({ storageState: STORAGE_STATES.bookkeeper });

  test('AC-509: the bookkeeper sees the page, gallery and binary list included', async ({
    page,
  }) => {
    await page.goto(`/projects/${(await seededProject(page.request)).id}`);

    // Bookkeeper reaches the page (holds `attachment:read` unscoped per
    // api.md §14.3).
    await expect(page.getByTestId('project-detail-page')).toBeVisible();
    await expect(page.getByTestId('not-permitted-view')).toHaveCount(0);

    // The gallery and binary list read surfaces render for bookkeeper
    // via the `attachmentScopeForCaller` unscoped branch.
    await expect(page.getByTestId('project-detail-photos')).toBeVisible();
    await expect(page.getByTestId('project-detail-binaries')).toBeVisible();
  });
});
