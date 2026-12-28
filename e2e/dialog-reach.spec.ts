import { test, expect, type Page } from '@playwright/test';
import { STORAGE_STATES } from './storage-states';
import { SEED_USERS } from '../src/test/seedAssumptions';
import { RESTORE_CONFIRMATION_PHRASE } from '../src/config/dataExchangeConfig';

/**
 * AC-857: every dialog can be read and left on a phone, in both orientations.
 * One dialog per layout; the photo and PDF views, which hold one fixed button,
 * are left out. Reachable = the wheel brings its top and its last button fully
 * into view (`scrollIntoView` would also move content no finger can), and
 * nothing covers a button.
 *
 * Runs under `chromium-mutating`: it stores a draft invoice, and deletes it.
 */

// The service worker would send requests past `page.route`.
test.use({ storageState: STORAGE_STATES.owner, serviceWorkers: 'block' });

const LINES = Array.from({ length: 20 }, (_, i) => ({
  description: `Fassade grundieren und streichen, Abschnitt ${i + 1}`,
  quantity: 1,
  unit: 'm²',
  unitPrice: 10,
  taxRate: 19,
}));

let projectId: string;
let draftId: string;
let issuedId: string;

test.beforeAll(async ({ request }) => {
  const { data } = await (await request.get('/api/projects')).json();
  projectId = data.find((p: { status: string }) => p.status === 'rechnung_faellig').id;
  const res = await request.post('/api/invoices', {
    data: { projectId, lines: LINES, taxMode: 'standard', performanceDate: '2026-04-10' },
  });
  expect(res.ok(), await res.text()).toBe(true);
  draftId = (await res.json()).id;
  const issued = await (await request.get('/api/invoices?status=issued&limit=1')).json();
  issuedId = issued.data[0].id;
});

test.afterAll(async ({ request }) => {
  const { version } = await (await request.get(`/api/invoices/${draftId}`)).json();
  const res = await request.delete(`/api/invoices/${draftId}?expectedVersion=${version}`);
  expect(res.ok(), await res.text()).toBe(true);
});

const press = (testId: string) => (page: Page) => page.getByTestId(testId).first().click();
const draftRow = (page: Page) => page.getByTestId(`invoice-row-${draftId}`);

const DIALOGS: {
  dialog: string;
  path: () => string;
  open: (page: Page) => Promise<void>;
  last: string;
}[] = [
  {
    dialog: 'the issue confirmation with 20 lines',
    path: () => `/projects/${projectId}`,
    open: (page) => draftRow(page).getByTestId('invoice-issue-button').click(),
    last: 'confirm-ok',
  },
  {
    dialog: 'the invoice draft form with 20 lines',
    path: () => `/projects/${projectId}`,
    open: (page) => draftRow(page).getByTestId('invoice-draft-edit').click(),
    last: 'invoice-form-save',
  },
  {
    dialog: 'the customer form',
    path: () => '/customers',
    open: press('customer-create-button'),
    last: 'customer-submit',
  },
  {
    dialog: 'the change of a project’s customer',
    path: () => `/projects/${projectId}`,
    open: press('project-detail-customer-edit'),
    last: 'project-customer-save',
  },
  {
    dialog: 'the password change',
    path: () => '/kanban',
    open: async (page) => {
      await press('user-menu-trigger')(page);
      await page.getByText('Passwort ändern').click();
    },
    last: 'pw-change-submit',
  },
  {
    dialog: 'the export',
    path: () => '/daten',
    open: press('data-export-button'),
    last: 'export-job-start',
  },
  {
    dialog: 'the user panel, whose four buttons need the most width',
    path: () => '/users',
    open: (page) => page.getByRole('cell', { name: SEED_USERS.worker1.displayName }).click(),
    last: 'user-delete-button',
  },
  {
    dialog: 'the Storno with an error',
    path: () => `/rechnungen/${issuedId}`,
    open: async (page) => {
      await press('invoice-detail-cancel-button')(page);
      await press('invoice-cancel-confirm')(page);
      await expect(page.getByRole('alert')).toBeVisible();
    },
    last: 'invoice-cancel-confirm',
  },
  {
    dialog: 'the import with an error',
    path: () => '/daten',
    open: async (page) => {
      // Refused here: a started import would reach the data of the other tests.
      await page.route('**/api/import-jobs', (route) =>
        route.request().method() === 'POST' ? route.fulfill({ status: 500 }) : route.continue(),
      );
      await page.getByTestId('data-import-file-input').setInputFiles({
        name: 'export.zip',
        mimeType: 'application/zip',
        buffer: Buffer.from('zip'),
      });
      await page.getByTestId('import-job-phrase-input').fill(RESTORE_CONFIRMATION_PHRASE);
      await press('import-job-start')(page);
      await expect(page.getByTestId('import-job-start-error')).toBeVisible();
    },
    last: 'import-job-start',
  },
];

for (const viewport of [
  { width: 360, height: 640 },
  { width: 568, height: 320 },
  // Wider than 768 px: the buttons stand in a row, not stacked.
  { width: 844, height: 390 },
]) {
  test.describe(`AC-857: at ${viewport.width}×${viewport.height}`, () => {
    test.use({ viewport });

    for (const { dialog, path, open, last } of DIALOGS) {
      test(`${dialog} can be reached to its top and every button`, async ({ page }) => {
        await page.goto(path());
        await open(page);
        const button = page.getByTestId(last);
        const box = page.locator('fieldset, [role="dialog"]').filter({ has: button }).last();
        const top = box.getByRole('heading').first();

        await expect(top).toBeVisible();
        await page.mouse.move(viewport.width / 2, viewport.height / 2);
        for (const [part, distance] of [[button, 5000] as const, [top, -5000] as const]) {
          // A list inside the dialog scrolls first, so more than one turn.
          await expect(async () => {
            await page.mouse.wheel(0, distance);
            await expect(part).toBeInViewport({ ratio: 1, timeout: 300 });
          }).toPass({ timeout: 5000 });
        }
        // `trial` clicks nothing, but fails for a button that is covered. It
        // scrolls by script, also a box with `overflow: hidden`, which no finger can.
        for (const enabled of await box.locator('button:enabled').all()) {
          await enabled.click({ trial: true, timeout: 3000 });
          const forced = await box.evaluate((el) =>
            [el, ...el.querySelectorAll('*')]
              .filter((e) => e.scrollLeft !== 0 || e.scrollTop !== 0)
              .filter((e) => getComputedStyle(e).overflow.includes('hidden'))
              .map((e) => e.className),
          );
          expect(forced).toEqual([]);
        }
      });
    }
  });
}
