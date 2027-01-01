import { test, expect, type Locator, type Page } from '@playwright/test';
import { STRINGS } from '../src/config/strings';
import { seededProject } from './seeded-project';

/**
 * What a second click on a button that closes its form, dialog or side panel
 * hits. Only a real browser hit-tests. Stores nothing.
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

interface Point {
  x: number;
  y: number;
}

async function centerOf(target: Locator): Promise<Point> {
  const box = (await target.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

const WAYS = [
  {
    way: 'click',
    press: async (page: Page, { x, y }: Point, clickCount: number) => {
      await page.mouse.move(x, y);
      // `mouse.click` with a count of 2 would click twice.
      await page.mouse.down({ clickCount });
      await page.mouse.up({ clickCount });
    },
  },
  { way: 'tap', press: (page: Page, { x, y }: Point) => page.touchscreen.tap(x, y) },
];
type Press = (typeof WAYS)[number]['press'];
const click = WAYS[0]!.press;

const stopClock = (page: Page) => page.clock.pauseAt(Date.now() + 5000);

async function pressTwice(page: Page, press: Press, point: Point) {
  await stopClock(page);
  await press(page, point, 1);
  await page.clock.runFor(WITHIN_MS);
  await press(page, point, 2);
}

for (const { way, press } of WAYS) {
  test(`AC-950: a second ${way} does not reach the page beneath, a later one does`, async ({
    page,
  }) => {
    await page.goto('/projects');
    await expect(page.getByTestId('project-archive-button').first()).toBeVisible();
    await page.getByTestId('project-create-button').click();
    const button = page.getByRole('button', { name: STRINGS.ui.cancel });
    const point = await centerOf(button);

    await pressTwice(page, press, point);

    await expect(button).toBeHidden();
    await expect(page).toHaveURL(/\/projects$/);

    // A row lies there, and it opens its project.
    await page.clock.runFor(AFTER_MS);
    await press(page, point, 1);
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

    await pressTwice(page, press, await centerOf(page.getByTestId('confirm-ok')));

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

  await pressTwice(page, click, await centerOf(page.getByTestId('confirm-cancel')));

  await page.keyboard.type('.neu');
  await expect(name).toHaveValue('anna.neu');
});

/** Holds every attempt to create a project. Calling an entry answers that attempt. */
async function holdCreate(page: Page) {
  const attempts: ((status: number) => Promise<void>)[] = [];
  await page.route('**/api/projects', (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    attempts.push((status) => route.fulfill({ status, json: {} }));
  });
  return attempts;
}

async function fillNewProject(page: Page): Promise<Locator> {
  await page.goto('/projects');
  await expect(page.getByTestId('project-archive-button').first()).toBeVisible();
  await page.getByTestId('project-create-button').click();
  await page.getByTestId('project-title-input').fill('Treppenhaus');
  await page.getByTestId('project-customer-select').getByRole('combobox').click();
  await page.getByRole('option').first().click();
  return page.getByTestId('project-submit');
}

test('AC-950: a form that closes once the server has answered takes the second click', async ({
  page,
}) => {
  const attempts = await holdCreate(page);
  const button = await fillNewProject(page);
  const point = await centerOf(button);
  await stopClock(page);

  await click(page, point, 1);
  await expect.poll(() => attempts.length).toBe(1);
  await page.clock.runFor(WITHIN_MS - 50);
  await attempts[0]!(201);
  await expect(button).toBeHidden();
  await page.clock.runFor(50);
  await click(page, point, 2);

  await expect(page).toHaveURL(/\/projects$/);
});

test('AC-950: a form that closes after the half second leaves the page usable', async ({
  page,
}) => {
  const attempts = await holdCreate(page);
  const button = await fillNewProject(page);
  const point = await centerOf(button);
  await stopClock(page);

  await click(page, point, 1);
  await expect.poll(() => attempts.length).toBe(1);
  await page.clock.runFor(WITHIN_MS + AFTER_MS + 50);
  await attempts[0]!(201);
  await expect(button).toBeHidden();
  await click(page, point, 1);

  await expect(page).toHaveURL(/\/projects\/.+/);
});

test('AC-950: a form that stays open takes the next click at once', async ({ page }) => {
  const attempts = await holdCreate(page);
  const button = await fillNewProject(page);
  await stopClock(page);

  await click(page, await centerOf(button), 1);
  await expect.poll(() => attempts.length).toBe(1);
  await attempts[0]!(500);
  await expect(button).toBeEnabled();
  await click(page, await centerOf(button), 2);

  await expect.poll(() => attempts.length).toBe(2);
});

// These have no `<form>` around the button: `clickShield.ts` knows them by their role.
test.describe('AC-950: a second click does not reach what lies beneath', () => {
  test('the side panel', async ({ page }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    await page.goto('/kanban');
    const card = page.locator('[data-testid^="project-card-"]').first();
    const id = (await card.getAttribute('data-testid'))!.replace('project-card-', '');
    await page.goto(`/projects/${id}`);
    const archive = page.getByTestId('project-detail-archive');
    const point = await centerOf(archive);
    await page.goto('/kanban');
    await card.click();
    // The title of the panel opens that page.
    await expect(page.getByTestId('detail-open-page')).toBeVisible();

    await pressTwice(page, click, point);

    await expect(page).toHaveURL(new RegExp(id));
    await expect(archive).toBeVisible();
    await expect(page.getByTestId('confirm-dialog')).toBeHidden();
  });

  test('the user panel', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/users');
    await page.locator('tbody tr').first().click();
    const button = page.getByRole('button', { name: STRINGS.ui.close, exact: true });

    await pressTwice(page, click, await centerOf(button));

    await expect(button).toBeHidden();
  });

  test('the confirmed password change', async ({ page }) => {
    await page.route('**/api/auth/change-password', (route) => route.fulfill({ json: {} }));
    await page.goto('/projects');
    await expect(page.getByTestId('project-archive-button').first()).toBeVisible();
    await page.getByTestId('user-menu-trigger').click();
    await page.getByTestId('pw-change-button').click();
    for (const field of ['current', 'new', 'confirm']) {
      await page.getByTestId(`pw-change-${field}`).fill('gleich');
    }
    await page.keyboard.press('Enter');
    const button = page.getByTestId('pw-change-done');

    await pressTwice(page, click, await centerOf(button));

    await expect(button).toBeHidden();
    await expect(page).toHaveURL(/\/projects$/);
  });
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
