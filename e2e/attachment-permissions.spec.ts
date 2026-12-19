import { test, expect, type PlaywrightWorkerArgs } from '@playwright/test';
import { STORAGE_STATES } from './storage-states';

/**
 * The bookkeeper on the Project Detail Page: reads it (unscoped
 * `attachment:read`, api.md §14.3), gets no upload control. Server-layer
 * contracts live in `src/server/__tests__/`.
 *
 * Runs under `chromium` (read-only): it only asserts visibility.
 *
 * Leans on the seeded project with number suffix `-007` (see
 * `src/server/seed/business.ts` ASSIGNMENT_SPECS).
 */

/**
 * The id of the seeded project with this number suffix. The bookkeeper's
 * storage state is not the owner's, so a per-request owner context reads
 * the project list.
 */
async function seededProjectId(
  playwright: PlaywrightWorkerArgs['playwright'],
  suffix: string,
): Promise<string> {
  const ownerCtx = await playwright.request.newContext({
    baseURL: test.info().project.use.baseURL,
    storageState: STORAGE_STATES.owner,
  });
  try {
    const res = await ownerCtx.get('/api/projects');
    expect(res.ok(), `GET /api/projects returned ${res.status()}`).toBe(true);
    const body = (await res.json()) as { data: Array<{ id: string; number: string }> };
    const hit = body.data.find((p) => p.number.endsWith(suffix));
    expect(hit, `no seeded project with number ending in ${suffix}`).toBeDefined();
    return hit!.id;
  } finally {
    await ownerCtx.dispose();
  }
}

test.describe('bookkeeper on the Project Detail Page', () => {
  test.use({ storageState: STORAGE_STATES.bookkeeper });

  test('AC-509: the bookkeeper sees the page, gallery and binary list included', async ({
    page,
    playwright,
  }) => {
    await page.goto(`/projects/${await seededProjectId(playwright, '-007')}`);

    // Bookkeeper reaches the page (holds `attachment:read` unscoped per
    // api.md §14.3).
    await expect(page.getByTestId('project-detail-page')).toBeVisible();
    await expect(page.getByTestId('not-permitted-view')).toHaveCount(0);

    // The gallery and binary list read surfaces render for bookkeeper
    // via the `attachmentScopeForCaller` unscoped branch.
    await expect(page.getByTestId('project-detail-photos')).toBeVisible();
    await expect(page.getByTestId('project-detail-binaries')).toBeVisible();
  });

  test('AC-121: the bookkeeper gets no upload control', async ({ page, playwright }) => {
    await page.goto(`/projects/${await seededProjectId(playwright, '-007')}`);
    // The page has rendered, so an absent control is a hidden one.
    await expect(page.getByTestId('project-detail-binaries')).toBeVisible();

    // Bookkeeper lacks `attachment:write` (api.md §14.3).
    await expect(page.getByTestId('attachment-photo-input')).toHaveCount(0);
    await expect(page.getByTestId('attachment-binary-input')).toHaveCount(0);
  });
});
