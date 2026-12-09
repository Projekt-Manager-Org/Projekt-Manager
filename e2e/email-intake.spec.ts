import { test, expect } from '@playwright/test';
import { STORAGE_STATES } from './storage-states';
import { STRINGS } from '../src/config/strings';
import type { ExtractionResult } from '../src/api/client';
import type { Address } from '../src/domain/types';

/**
 * Email intake Review step — the project number's free / taken verdict
 * (AC-478, AC-479), as on Create Project — and the dialog's [vis] ACs.
 *
 * The extraction service is external, so its answer is stubbed; the
 * verdict itself runs against the seeded project list.
 */

test.use({ storageState: STORAGE_STATES.owner });

/** An extraction that found every field, a separate Baustelle included. */
const ALL_FOUND: ExtractionResult = {
  customer: {
    name: 'Hausverwaltung Kranz',
    phone: '0221 4711',
    email: 'kranz@example.de',
    street: 'Ringstraße 4',
    zip: '50667',
    city: 'Köln',
  },
  project: {
    title: 'Dachrinne erneuern',
    description: 'Die Rinne ist undicht.',
    siteAddress: { street: 'Gartenweg 12', zip: '51063', city: 'Köln' },
  },
};

/**
 * An extraction that found some fields: each missing one beside a found
 * one, so no field can borrow its neighbour's value.
 */
const SOME_FOUND: ExtractionResult = {
  customer: {
    name: 'Familie Brandt',
    phone: null,
    email: 'brandt@example.de',
    street: null,
    zip: '50667',
    city: 'Köln',
  },
  project: { title: null, description: 'Die Rinne ist undicht.', siteAddress: null },
};

/** An extraction that found nothing. */
const NOTHING_FOUND: ExtractionResult = {
  customer: { name: null, phone: null, email: null, street: null, zip: null, city: null },
  project: { title: null, description: null, siteAddress: null },
};

test('AC-478: the review form checks the number it would save', async ({ page }) => {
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
        project: { title: 'Dachrinne erneuern', description: null, siteAddress: null },
      },
    }),
  );
  const listed = await page.request.get('/api/projects?limit=1&includeArchived=true');
  const takenNumber = ((await listed.json()) as { data: { number: string }[] }).data[0]!.number;

  await page.goto('/');
  await page.getByTestId('extract-button').click();
  await page.getByTestId('extract-email-input').fill('Bitte die Dachrinne erneuern.');
  await page.getByTestId('extract-submit').click();

  // Opening the review form checks the generated number it shows.
  const verdict = page
    .getByTestId('project-number-available')
    .or(page.getByTestId('project-number-taken'));
  await expect(verdict).toBeVisible();

  const numberInput = page.getByTestId('extract-project-number');
  await test.step('AC-479 an edit clears the verdict on the replaced number', async () => {
    await numberInput.fill(takenNumber);
    await expect(verdict).toHaveCount(0);
  });

  // Leaving the field checks the typed number.
  await page.getByTestId('extract-project-title').focus();
  await expect(page.getByTestId('project-number-taken')).toContainText(takenNumber);
});

test('AC-478: a failed number check shows no verdict', async ({ page }) => {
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
        project: { title: 'Dachrinne erneuern', description: null, siteAddress: null },
      },
    }),
  );
  const isNumberCheck = (url: URL) =>
    url.pathname === '/api/projects' && url.searchParams.has('search');
  await page.route(isNumberCheck, (route) =>
    route.fulfill({ status: 500, json: { code: 'SERVER_ERROR', message: 'Serverfehler' } }),
  );

  await page.goto('/');
  await page.getByTestId('extract-button').click();
  await page.getByTestId('extract-email-input').fill('Bitte die Dachrinne erneuern.');
  const check = page.waitForResponse((res) => isNumberCheck(new URL(res.url())));
  await page.getByTestId('extract-submit').click();
  await check;
  await expect(page.getByTestId('extract-project-number')).toBeVisible();

  await expect(page.getByTestId('project-number-available')).toHaveCount(0);
  await expect(page.getByTestId('project-number-taken')).toHaveCount(0);
});

// The dialog's Paste and Review steps (ui/email-intake.md §8.12): a
// test.step per [vis] AC. Nothing is saved, so the test writes nothing.
test('walks the email intake ACs', async ({ page }) => {
  await page.route('**/api/extract/status', (route) =>
    route.fulfill({ json: { configured: true } }),
  );
  // Each extraction is answered with `answer` once `held` resolves.
  let answer = NOTHING_FOUND;
  let held = Promise.resolve();
  const sent: string[] = [];
  await page.route('**/api/extract', async (route) => {
    sent.push((route.request().postDataJSON() as { text: string }).text);
    await held;
    await route.fulfill({ json: answer });
  });

  const dialog = page.locator('form', {
    has: page.getByRole('heading', { name: STRINGS.ui.extractEmail }),
  });
  const text = page.getByTestId('extract-email-input');
  const submit = page.getByTestId('extract-submit');
  const review = page.getByTestId('extract-customer-name');
  const open = async () => {
    await page.getByTestId('extract-button').click();
    await expect(text).toBeVisible();
  };
  const cancel = async () => {
    await dialog.getByRole('button', { name: STRINGS.ui.cancel }).click();
    await expect(dialog).toHaveCount(0);
  };
  // The other customer inputs carry no test id and their labels no `for`:
  // each sits beside its label. The Baustelle's like-named ones are in its fieldset.
  const customerInput = (label: string) =>
    dialog.locator(
      `xpath=.//div[label[normalize-space()="${label}"]]/input` +
        `[not(ancestor::fieldset/legend[normalize-space()="${STRINGS.projects.siteAddressLabel}"])]`,
    );
  const toggle = dialog.getByRole('checkbox', {
    name: STRINGS.projects.siteAddressIdenticalToggle,
  });

  /** Every review field shows what `result` found, or nothing. */
  const expectReview = async ({ customer, project }: ExtractionResult) => {
    // The customer search starts with the extracted name (§8.12).
    await expect(page.getByTestId('extract-customer-search')).toHaveValue(customer.name ?? '');
    await expect(review).toHaveValue(customer.name ?? '');
    await expect(customerInput(STRINGS.ui.street)).toHaveValue(customer.street ?? '');
    await expect(customerInput(STRINGS.ui.zip)).toHaveValue(customer.zip ?? '');
    await expect(customerInput(STRINGS.ui.city)).toHaveValue(customer.city ?? '');
    await expect(customerInput(STRINGS.ui.phone)).toHaveValue(customer.phone ?? '');
    await expect(customerInput(STRINGS.ui.email)).toHaveValue(customer.email ?? '');
    // No extraction finds a number.
    await expect(page.getByTestId('extract-project-number')).toHaveValue('');
    await expect(page.getByTestId('extract-project-title')).toHaveValue(project.title ?? '');
    const site: Address | null = project.siteAddress;
    if (site) {
      await expect(toggle).not.toBeChecked();
      for (const field of ['street', 'zip', 'city'] as const) {
        await expect(page.getByTestId(`project-site-${field}-input`)).toHaveValue(site[field]);
      }
    } else {
      // No own Baustelle found: the site is the customer's address.
      await expect(toggle).toBeChecked();
    }
  };

  await page.goto('/');

  await test.step('AC-106 the extract action is disabled while the text is blank or an extraction is in flight', async () => {
    await open();
    await expect(submit).toBeDisabled();
    await text.fill(' \n\t ');
    await expect(submit).toBeDisabled();
    await text.fill('Bitte die Dachrinne erneuern.');
    await expect(submit).toBeEnabled();
    await text.fill('');
    await expect(submit).toBeDisabled();

    let release!: () => void;
    held = new Promise((resolve) => (release = resolve));
    await text.fill('Bitte die Dachrinne erneuern.');
    await submit.click();
    await expect.poll(() => sent.length).toBe(1);
    await expect(submit).toBeDisabled();
    release();
    await expect(review).toBeVisible();
    await cancel();
  });

  await test.step('AC-732 a successful extraction fills the fields it found and leaves the rest empty', async () => {
    for (const result of [ALL_FOUND, SOME_FOUND, NOTHING_FOUND]) {
      answer = result;
      await open();
      await text.fill('Bitte die Dachrinne erneuern.');
      await submit.click();
      await expect(review).toBeVisible();
      await expectReview(result);
      await cancel();
    }
  });
});
