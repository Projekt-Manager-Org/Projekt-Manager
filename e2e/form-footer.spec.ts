import { test, expect, type Page } from '@playwright/test';

/**
 * #1514: on an office laptop, the forms taller than the screen show their
 * buttons and the error of a failed save without scrolling. The save goes by
 * Enter: a click would scroll its button into view first.
 */

// The service worker would send requests past `page.route`.
test.use({ viewport: { width: 1366, height: 768 }, serviceWorkers: 'block' });

const ADDRESS = { street: 'Hauptstraße 1', zip: '12345', city: 'Berlin' };

// The entry shows only while extraction is configured; e2e has no key.
test.beforeEach(({ page }) =>
  page.route('**/api/extract/status', (route) => route.fulfill({ json: { configured: true } })),
);

async function openIntake(page: Page, siteAddress: object | null) {
  await page.route('**/api/extract', (route) =>
    route.fulfill({
      json: {
        customer: { name: null, phone: null, email: null, ...ADDRESS },
        project: { title: null, siteAddress },
      },
    }),
  );
  await page.getByTestId('extract-button').click();
  await page.getByTestId('extract-email-input').fill('Anfrage');
  await page.getByTestId('extract-submit').click();
}

const FORMS: {
  form: string;
  path: string;
  open: (page: Page) => Promise<void>;
  name: string;
  save: string;
}[] = [
  {
    form: 'the new customer',
    path: '/customers',
    open: (page) => page.getByTestId('customer-create-button').click(),
    name: 'customer-name-input',
    save: 'customer-submit',
  },
  {
    form: 'the customer edit',
    path: '/customers',
    open: (page) => page.locator('tbody tr').first().click(),
    name: 'customer-name-input',
    save: 'customer-save',
  },
  {
    form: 'the email intake',
    path: '/kanban',
    open: (page) => openIntake(page, null),
    name: 'extract-customer-name',
    save: 'extract-save',
  },
];

for (const { form, path, open, name, save } of FORMS) {
  test(`#1514: ${form} shows its buttons and a failed save`, async ({ page }) => {
    await page.route('**/api/customers{,/*}', (route) =>
      route.request().method() === 'GET' ? route.continue() : route.abort(),
    );

    await page.goto(path);
    await open(page);
    const button = page.getByTestId(save);
    await expect(button).toBeInViewport({ ratio: 1 });

    await page.getByTestId(name).fill('Neuer Kunde #1514');
    await page.getByTestId(name).press('Enter');
    await expect(page.getByText(/Netzwerkfehler/)).toBeInViewport({ ratio: 1 });
    await expect(button).toBeInViewport({ ratio: 1 });
  });
}

test('#1514: the email intake shows why it refuses an incomplete Baustelle', async ({ page }) => {
  await page.goto('/kanban');
  await openIntake(page, { ...ADDRESS, zip: null });
  await page.getByTestId('extract-customer-name').fill('Neuer Kunde #1514');
  await page.getByTestId('extract-customer-name').press('Enter');
  await expect(page.getByTestId('extract-project-site-address-error')).toBeInViewport({ ratio: 1 });
});
