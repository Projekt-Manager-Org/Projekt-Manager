import { test, expect, type Page, type Route } from '@playwright/test';

/** As without the VPN: nothing is refused, nothing answered. */
const SILENCE = () => {};

/** Loads `path` in a browser that has opened the app before; `failure` meets every request. */
async function openWithoutServer(
  page: Page,
  path: string,
  failure: (route: Route) => unknown,
): Promise<void> {
  await page.goto('/kanban');
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await page.context().route('**', failure);
  await page.goto(path, { timeout: 10_000 });
  await expect(page.getByText('Der Server ist gerade nicht erreichbar.')).toBeVisible();
}

test.describe('AC-975: a page load without the app’s page', () => {
  const FAILURES: [string, (route: Route) => unknown, string, number][] = [
    ['a silent server', SILENCE, 'asks for the VPN', 1],
    // As while the app restarts behind its proxy: an answer, so the VPN is on.
    ['a server error', (route) => route.fulfill({ status: 502 }), 'does not ask for the VPN', 0],
  ];

  for (const [when, failure, asks, questions] of FAILURES) {
    test(`${when}: says so, ${asks}, and opens the app once there is one`, async ({
      page,
      context,
    }) => {
      await openWithoutServer(page, '/projects', failure);
      await expect(page.getByText('Ist das VPN eingeschaltet?')).toHaveCount(questions);

      await context.unroute('**');
      await expect(page.getByTestId('project-table')).toBeVisible({ timeout: 20_000 });
      await expect(page).toHaveURL('/projects');
    });
  }
});

test('AC-652: a push opened while the server is unreachable opens its page, not a message to the notice', async ({
  page,
  context,
}) => {
  await openWithoutServer(page, '/projects', SILENCE);

  // No test can click a notification of the system: the worker gets the event itself.
  const opened = await context.serviceWorkers()[0].evaluate(async (url) => {
    let openedUrl: string | null = null;
    let work: Promise<unknown> | undefined;
    const worker = self as unknown as EventTarget & { clients: object };
    Object.assign(worker.clients, { openWindow: async (to: string) => void (openedUrl = to) });
    worker.dispatchEvent(
      Object.assign(new Event('notificationclick'), {
        notification: { data: { url }, close: () => {} },
        waitUntil: (promise: Promise<unknown>) => void (work = promise),
      }),
    );
    await work;
    return openedUrl;
  }, '/customers');

  expect(opened).toBe('/customers');
});
