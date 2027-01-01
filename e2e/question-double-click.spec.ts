import { test, expect, type Locator, type Page } from '@playwright/test';
import { STRINGS } from '../src/config/strings';
import { seededProject } from './seeded-project';

/**
 * What a second click on a button of a question (`ConfirmDialog`) hits. Only a
 * real browser hit-tests. Stores nothing.
 *
 * The clicks go to coordinates: `locator.click()` waits until nothing covers
 * its target, which hides the defect.
 */

// The service worker would send requests past `page.route`.
test.use({ hasTouch: true, serviceWorkers: 'block' });

// The half second is measured on a clock the test moves.
test.beforeEach(({ page }) => page.clock.install());

/** To the second press, just within the half second. */
const WITHIN_MS = 450;
/** From there to just after it. */
const AFTER_MS = 100;

async function centerOf(target: Locator): Promise<{ x: number; y: number }> {
  const box = (await target.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

const WAYS = [
  {
    way: 'click',
    press: (page: Page, x: number, y: number, clickCount: number) =>
      page.mouse.click(x, y, { clickCount }),
  },
  { way: 'tap', press: (page: Page, x: number, y: number) => page.touchscreen.tap(x, y) },
];
type Press = (typeof WAYS)[number]['press'];

async function pressTwice(page: Page, press: Press, button: Locator) {
  const { x, y } = await centerOf(button);
  await page.clock.pauseAt(Date.now() + 5000);
  await press(page, x, y, 1);
  await page.clock.runFor(WITHIN_MS);
  await press(page, x, y, 2);
}

for (const { way, press } of WAYS) {
  test(`AC-950: a second ${way} does not reach the page beneath, a later one does`, async ({
    page,
  }) => {
    await page.goto('/projects');
    await page.getByTestId('project-archive-button').first().click();
    const button = page.getByTestId('confirm-cancel');
    const { x, y } = await centerOf(button);

    await pressTwice(page, press, button);

    await expect(button).toBeHidden();
    await expect(page).toHaveURL(/\/projects$/);

    // A row lies there, and it opens its project.
    await page.clock.runFor(AFTER_MS);
    await press(page, x, y, 1);
    await expect(page).toHaveURL(/\/projects\/.+/);
  });

  test(`AC-950: a second ${way} does not answer the question that follows`, async ({ page }) => {
    const { id } = await seededProject(page.request);
    const archived: string[] = [];
    await page.route(`**/api/projects/${id}`, (route) => {
      if (route.request().method() !== 'DELETE') return route.fallback();
      archived.push(route.request().url());
      return route.abort();
    });
    await page.goto(`/projects/${id}`);
    const message = page.getByTestId('project-message-input');
    await message.fill('Gerüst steht.');
    await page.getByTestId('project-detail-archive').click();

    await pressTwice(page, press, page.getByTestId('confirm-ok'));

    await expect(page.getByText(STRINGS.ui.discardInputConfirm)).toBeVisible();
    await expect(message).toHaveValue('Gerüst steht.');
    expect(archived).toEqual([]);
  });
}

test('AC-950: after a double click on Weiter bearbeiten the user can type on', async ({ page }) => {
  await page.goto('/users');
  await page.getByTestId('user-create-button').click();
  const name = page.getByTestId('user-username-input');
  await name.pressSequentially('anna');
  await page.keyboard.press('Escape');

  await pressTwice(page, WAYS[0]!.press, page.getByTestId('confirm-cancel'));

  await page.keyboard.type('.neu');
  await expect(name).toHaveValue('anna.neu');
});

test('#1621: the safe answer is the bright button', async ({ page }) => {
  await page.goto('/customers');
  await page.getByTestId('customer-create-button').click();
  await page.getByTestId('customer-name-input').pressSequentially('Neuer');
  await page.getByRole('button', { name: STRINGS.ui.cancel }).click();
  const background = (testId: string) =>
    page.getByTestId(testId).evaluate((el) => getComputedStyle(el).backgroundColor);
  const dialog = await background('confirm-dialog');

  await expect(page.getByTestId('confirm-cancel')).toBeFocused();
  expect(await background('confirm-cancel')).not.toBe(dialog);
  expect(await background('confirm-ok')).toBe(dialog);
});
