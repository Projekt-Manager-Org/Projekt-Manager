import { expect, type Page } from '@playwright/test';

/**
 * Lets the next create POST to `path` reach the server, then drops its
 * response, as a lost connection would: the server stores the row and the
 * form, seeing a failure, stays open with its client-supplied id. Resolves
 * with that id once the browser has seen the failure.
 */
export async function loseNextCreateResponse(
  page: Page,
  path: string,
  submit: () => Promise<void>,
) {
  let createId: string | undefined;
  const matcher = (url: URL) => url.pathname === path;
  await page.route(matcher, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    createId = (route.request().postDataJSON() as { id: string }).id;
    await route.fetch();
    await route.abort('failed');
  });
  const failed = page.waitForEvent(
    'requestfailed',
    (r) => r.method() === 'POST' && new URL(r.url()).pathname === path,
  );
  await submit();
  await failed;
  await page.unroute(matcher);
  expect(createId, 'the create carried a client-supplied id').toBeDefined();
  return createId!;
}
