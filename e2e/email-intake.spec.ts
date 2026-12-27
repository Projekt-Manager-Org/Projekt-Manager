import { test, expect } from '@playwright/test';
import { STORAGE_STATES } from './storage-states';

/**
 * Email intake Review step — the project number's free / taken verdict
 * (AC-815), as on Create Project — and one save (AC-735).
 *
 * The extraction service is external, so its answer is stubbed; the
 * verdict itself runs against the seeded project list.
 */

test.use({ storageState: STORAGE_STATES.owner });

test('AC-815: the review form checks the number it would save', async ({ page }) => {
  // The entry shows only while extraction is configured; e2e has no key.
  await page.route('**/api/extract/status', (route) =>
    route.fulfill({ json: { configured: true } }),
  );
  await page.route('**/api/extract', (route) =>
    route.fulfill({
      json: {
        customer: {
          name: 'E2E Intake Kunde',
          phone: null,
          email: null,
          street: null,
          zip: null,
          city: null,
        },
        project: { title: 'Dachrinne erneuern', siteAddress: null },
      },
    }),
  );
  const listed = await page.request.get('/api/projects?limit=1&includeArchived=true');
  const takenNumber = ((await listed.json()) as { data: { number: string }[] }).data[0]!.number;

  await page.goto('/');
  await page.getByTestId('extract-button').click();
  await page.getByTestId('extract-email-input').fill('Bitte die Dachrinne erneuern.');
  await page.getByTestId('extract-submit').click();

  const numberInput = page.getByTestId('extract-project-number');
  const verdict = page
    .getByTestId('project-number-available')
    .or(page.getByTestId('project-number-taken'));
  await test.step('AC-815 leaving the empty field checks the generated number it would save', async () => {
    const generated = await numberInput.getAttribute('placeholder');
    expect(generated, 'the empty field shows the generated number').toBeTruthy();
    // Opening the form checks once; wait for it, so only the blur below
    // can send the request awaited next.
    await expect(verdict).toBeVisible();
    const blurCheck = page.waitForRequest((req) => {
      const url = new URL(req.url());
      return url.pathname === '/api/projects' && url.searchParams.get('search') === generated;
    });
    await numberInput.focus();
    await page.getByTestId('extract-project-title').focus();
    await blurCheck;
    await expect(verdict).toBeVisible();
  });

  // Leaving the field checks the typed number.
  await numberInput.fill(takenNumber);
  await page.getByTestId('extract-project-title').focus();
  const taken = page.getByTestId('project-number-taken');
  await expect(taken).toContainText(takenNumber);

  await test.step('AC-815 an edit clears the verdict on the replaced number', async () => {
    await numberInput.fill(`${takenNumber}-neu`);
    await expect(verdict).toHaveCount(0);
  });
});

// What the intake sends reaches the database: the component tests mock the
// API client.
test('AC-735: the customer and project found in an email are stored', async ({ page }) => {
  const stamp = Date.now() % 1_000_000_000;
  const text = `Bitte die Dachrinne erneuern. ${stamp}`;
  const { name, phone, email, street, zip, city } = {
    name: `E2E Intake ${stamp}`,
    phone: '0221 4711',
    email: 'kranz@example.de',
    street: 'Ringstraße 4',
    zip: '50667',
    city: 'Köln',
  };
  const project = {
    title: `Dachrinne ${stamp}`,
    siteAddress: { street: 'Gartenweg 12', zip: '51063', city: 'Bonn' },
  };
  await page.route('**/api/extract/status', (route) =>
    route.fulfill({ json: { configured: true } }),
  );
  await page.route('**/api/extract', (route) => {
    expect(route.request().postDataJSON()).toEqual({ text });
    return route.fulfill({
      json: { customer: { name, phone, email, street, zip, city }, project },
    });
  });

  await page.goto('/');
  await page.getByTestId('extract-button').click();
  await page.getByTestId('extract-email-input').fill(text);
  await page.getByTestId('extract-submit').click();
  await page.getByTestId('extract-save').click();
  await expect(page.getByTestId('extract-save')).toHaveCount(0);

  const { customers } = await (await page.request.get(`/api/customers?search=${stamp}`)).json();
  expect(customers).toEqual([
    expect.objectContaining({ name, phone, email, address: { street, zip, city } }),
  ]);
  const { data } = await (await page.request.get(`/api/projects?search=${stamp}`)).json();
  expect(data).toEqual([expect.objectContaining({ ...project, customerId: customers[0].id })]);

  // Later specs see the board they expect.
  expect((await page.request.delete(`/api/projects/${data[0].id}`)).ok()).toBe(true);
  expect((await page.request.delete(`/api/customers/${customers[0].id}`)).ok()).toBe(true);
});
