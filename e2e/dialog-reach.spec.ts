import { test, expect, type Page } from '@playwright/test';
import { STORAGE_STATES } from './storage-states';

/**
 * AC-857: every dialog can be read and left on a phone, in both orientations.
 * The dialogs with the most content. Reachable = the wheel brings its top and
 * its last button fully into view; `scrollIntoView` would also move content no
 * finger can.
 *
 * Runs under `chromium-mutating`: it stores a draft invoice, and deletes it.
 */

test.use({ storageState: STORAGE_STATES.owner });

const LINES = Array.from({ length: 20 }, (_, i) => ({
  description: `Fassade grundieren und streichen, Abschnitt ${i + 1}`,
  quantity: 1,
  unit: 'm²',
  unitPrice: 10,
  taxRate: 19,
}));

let projectId: string;
let draftId: string;

test.beforeAll(async ({ request }) => {
  const { data } = await (await request.get('/api/projects?limit=200')).json();
  projectId = data.find((p: { status: string }) => p.status === 'rechnung_faellig').id;
  const res = await request.post('/api/invoices', {
    data: { projectId, lines: LINES, taxMode: 'standard', performanceDate: '2026-04-10' },
  });
  expect(res.ok(), await res.text()).toBe(true);
  draftId = (await res.json()).id;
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
];

for (const viewport of [
  { width: 360, height: 640 },
  { width: 640, height: 360 },
]) {
  test.describe(`AC-857: at ${viewport.width}×${viewport.height}`, () => {
    test.use({ viewport });

    for (const { dialog, path, open, last } of DIALOGS) {
      test(`${dialog} can be reached to its top and its last button`, async ({ page }) => {
        await page.goto(path());
        await open(page);
        const button = page.getByTestId(last);
        const top = page
          .locator('form, [role="dialog"]')
          .filter({ has: button })
          .last()
          .getByRole('heading')
          .first();

        await expect(top).toBeVisible();
        await page.mouse.move(viewport.width / 2, viewport.height / 2);
        for (const [part, distance] of [[button, 5000] as const, [top, -5000] as const]) {
          // A list inside the dialog scrolls first, so more than one turn.
          await expect(async () => {
            await page.mouse.wheel(0, distance);
            await expect(part).toBeInViewport({ ratio: 1, timeout: 300 });
          }).toPass({ timeout: 5000 });
        }
      });
    }
  });
}
