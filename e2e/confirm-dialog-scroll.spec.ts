import { test, expect } from '@playwright/test';

/**
 * A confirmation taller than the screen: the invoice preview grows with the
 * invoice's lines. Scrolled with the wheel, not `scrollIntoView`, which also
 * moves content the user cannot scroll. The lines come from an edited
 * response, so the test writes nothing.
 */
test('every part of a confirmation taller than the screen can be scrolled to (#1455)', async ({
  page,
}) => {
  await page.setViewportSize({ width: 412, height: 780 });
  const list = await page.request.get('/api/invoices?limit=100');
  const invoices = (await list.json()) as { data: { status: string; projectId: string }[] };
  const draft = invoices.data.find((invoice) => invoice.status === 'draft');
  expect(draft, 'the seed holds no draft invoice').toBeDefined();
  const { projectId } = draft!;

  await page.route(
    (url) => url.pathname === '/api/invoices' && url.searchParams.get('projectId') === projectId,
    async (route) => {
      const response = await route.fetch();
      const json = (await response.json()) as { data: { status: string; lines: unknown[] }[] };
      for (const invoice of json.data) {
        if (invoice.status === 'draft') invoice.lines = Array(30).fill(invoice.lines[0]);
      }
      await route.fulfill({ response, json });
    },
  );
  await page.goto(`/projects/${projectId}`);
  await page.getByTestId('invoice-issue-button').first().click();

  const dialog = page.getByTestId('confirm-dialog');
  await expect(dialog.getByRole('listitem')).toHaveCount(30);
  await dialog.hover();

  await page.mouse.wheel(0, -5000);
  await expect(dialog.getByRole('heading')).toBeInViewport({ ratio: 1 });
  await page.mouse.wheel(0, 5000);
  await expect(page.getByTestId('confirm-cancel')).toBeInViewport({ ratio: 1 });
  await expect(page.getByTestId('confirm-ok')).toBeInViewport({ ratio: 1 });
});
