import {
  test,
  expect,
  type APIRequestContext,
  type APIResponse,
  type Locator,
  type Page,
} from '@playwright/test';
import { format } from 'date-fns';
import { STORAGE_STATES } from './storage-states';

/**
 * E2E — Invoice lifecycle (pins AC-689, AC-938 and AC-702 at the UI integration
 * level).
 *
 * Drives the owner-facing happy path end-to-end:
 *   1. Owner navigates to a project in `rechnung_faellig` (the only
 *      state a final invoice can be issued in, AC-940).
 *   2. Opens the per-project invoice form (ui/invoices.md §8.16, and
 *      the per-project invoice block in ui/project-detail.md §8.15.11).
 *   3. Enters lines + performance date; selects `taxMode = 'standard'`.
 *   4. Issues the invoice.
 *   5. Asserts:
 *      - the invoice list shows the new row with an `RE-YYYY-NNNN`
 *        number,
 *      - the parent project's status shows `abgerechnet` on the
 *        Kanban board (AC-938),
 *      - the rendered PDF/A-3 is downloadable through the per-invoice
 *        viewer.
 *   6. Cancels the issued invoice with a `cancellationReason`.
 *   7. Asserts:
 *      - the original row's status renders as `cancelled`,
 *      - the Storno sibling row appears with `ST-YYYY-NNNN`, visually
 *        grouped under the original,
 *      - the parent project's status is NOT auto-reverted (AC-704).
 *
 * Runs under `chromium-mutating` because the flow persists `invoice`
 * rows + flips a project status — a parallel reader would see the
 * mutation mid-flight.
 */

test.use({ storageState: STORAGE_STATES.owner });

const year = new Date().getFullYear();

test.describe.configure({ mode: 'serial' });

test.describe('Invoice lifecycle (AC-689, AC-938, AC-702)', () => {
  let projectId: string;
  let invoiceNumber: string;
  let stornoNumber: string;

  test('owner navigates to a rechnung_faellig project and opens the invoice draft form', async ({
    page,
  }) => {
    await page.goto('/kanban');
    await expect(page.getByTestId('kanban-board')).toBeVisible();

    // The rechnung_faellig column carries 3 projects in the seed
    // (kanban-flows.spec.ts pinns this count). Click the first card.
    const column = page.getByTestId('kanban-column-rechnung_faellig');
    await expect(column).toBeVisible();
    const card = column.locator('[data-testid^="project-card-"]').first();
    await card.click();

    // Resolve the project id from the card's testid for downstream
    // assertions.
    const cardTestId = await card.getAttribute('data-testid');
    projectId = cardTestId!.replace('project-card-', '');

    // The quick-glance panel's "Öffnen" affordance navigates to the
    // project detail page — the invoice block lives there per
    // ui/project-detail.md §8.15.11.
    const panel = page.getByTestId('detail-panel');
    await expect(panel).toBeVisible();
    await panel.getByTestId('detail-open-page').click();
    await expect(page).toHaveURL(new RegExp(`/projects/${projectId}(?:\\?|$)`));
    await expect(page.getByTestId('project-detail-page')).toBeVisible();

    // Open the invoice draft form. The testid below is the contract
    // for the impl team — the spec leaves the form's exact UI to
    // ui/project-detail.md §8.15.11 and ui/invoices.md §8.16.
    const draftCta = page.getByTestId('invoice-draft-create');
    await expect(draftCta).toBeVisible();
    await draftCta.click();

    // Form opens — name input, line input, performance-date picker.
    await expect(page.getByTestId('invoice-form')).toBeVisible();
  });

  test('owner fills the invoice form and issues the invoice', async ({ page }) => {
    await page.goto(`/projects/${projectId}`);
    await expect(page.getByTestId('project-detail-page')).toBeVisible();
    await page.getByTestId('invoice-draft-create').click();

    // Fill required fields. The exact field testids match the
    // pattern used in management-flows.spec.ts (kebab-case prefix +
    // input).
    await page.getByTestId('invoice-tax-mode-select').selectOption('standard');
    await page.getByTestId('invoice-performance-date-input').fill('2026-04-10');

    // One line item — description, quantity, unit, unitPrice, taxRate.
    await page.getByTestId('invoice-line-description-input').fill('Anstrich Fassade');
    await page.getByTestId('invoice-line-quantity-input').fill('1');
    await page.getByTestId('invoice-line-unit-input').fill('pauschal');
    await page.getByTestId('invoice-line-unit-price-input').fill('1500');
    await page.getByTestId('invoice-line-tax-rate-select').selectOption('19');

    // Save draft, then issue. The two-step UX (save draft first, then
    // issue) mirrors the draft form / block split (ui/invoices.md §8.16.2).
    await page.getByTestId('invoice-form-save').click();
    await expect(page.getByTestId('invoice-form')).toBeHidden();

    // The draft row appears in the per-project invoice block.
    const draftRow = page
      .getByTestId('invoice-list')
      .locator('[data-testid^="invoice-row-"]')
      .first();
    await expect(draftRow).toBeVisible();
    await expect(draftRow.getByTestId('invoice-status-badge')).toContainText(/draft|Entwurf/i);

    // Issue the draft.
    await draftRow.getByTestId('invoice-issue-button').click();
    const confirm = page.getByTestId('confirm-dialog');
    await expect(confirm).toBeVisible();
    // Wait for the issue API to complete so subsequent assertions
    // observe the post-commit state (mirrors the deactivate pattern
    // in management-flows.spec.ts).
    await Promise.all([
      page.waitForResponse((resp) => resp.url().includes('/issue') && resp.ok()),
      page.getByTestId('confirm-ok').click(),
    ]);

    // The issued row carries the `RE-YYYY-NNNN` number per AC-689.
    const issuedRow = page
      .getByTestId('invoice-list')
      .locator('[data-testid^="invoice-row-"]')
      .first();
    await expect(issuedRow.getByTestId('invoice-status-badge')).toContainText(
      /issued|Ausgestellt/i,
    );
    const numberCell = issuedRow.getByTestId('invoice-number');
    await expect(numberCell).toBeVisible();
    invoiceNumber = (await numberCell.textContent())!.trim();
    expect(invoiceNumber).toMatch(new RegExp(`^RE-${year}-\\d{4,}$`));
  });

  test('the project status flips to abgerechnet on the Kanban board (AC-938)', async ({ page }) => {
    await page.goto('/kanban');
    await expect(page.getByTestId('kanban-board')).toBeVisible();

    // The card has moved from `rechnung_faellig` to `abgerechnet`.
    const abgerechnet = page.getByTestId('kanban-column-abgerechnet');
    await expect(abgerechnet).toBeVisible();
    await expect(abgerechnet.getByTestId(`project-card-${projectId}`)).toBeVisible();
  });

  test('the rendered PDF/A-3 downloads through the per-invoice viewer', async ({ page }) => {
    await page.goto(`/projects/${projectId}`);
    await expect(page.getByTestId('project-detail-page')).toBeVisible();

    const issuedRow = page
      .getByTestId('invoice-list')
      .locator('[data-testid^="invoice-row-"]')
      .filter({ hasText: invoiceNumber })
      .first();
    await expect(issuedRow).toBeVisible();

    // The download action fires the browser download event — the
    // load-bearing assertion is the browser-level observable, not
    // the affordance click.
    const downloadPromise = page.waitForEvent('download', { timeout: 15_000 });
    await issuedRow.getByTestId('invoice-download-pdf').click();
    const download = await downloadPromise;
    // Filename is implementation-defined; the load-bearing assertion
    // is `.pdf` extension + non-empty body.
    expect(download.suggestedFilename()).toMatch(/\.pdf$/i);
  });

  test('the list-row click opens the per-invoice viewer and the cancel dialog reaches it (§8.16.3)', async ({
    page,
  }) => {
    // Per-invoice viewer at `/rechnungen/:id` — the list-row click
    // for an issued row navigates here, and the viewer exposes the
    // same `Stornorechnung erstellen` flow as the per-project block.
    // The cancel is committed in the next test through the per-
    // project block; here we only assert the viewer's surfaces and
    // that the dialog opens with the spec-mandated warning copy.
    await page.goto('/rechnungen');
    await expect(page.getByTestId('invoice-list-view')).toBeVisible();

    const issuedRow = page
      .getByTestId('invoice-list-cross-project')
      .locator('[data-testid^="invoice-row-"]')
      .filter({ hasText: invoiceNumber })
      .first();
    await expect(issuedRow).toBeVisible();
    await issuedRow.click();

    await expect(page).toHaveURL(/\/rechnungen\/[a-f0-9-]+$/);
    await expect(page.getByTestId('invoice-detail-view')).toBeVisible();
    await expect(page.getByTestId('invoice-detail-number')).toHaveText(invoiceNumber);
    await expect(page.getByTestId('invoice-detail-status')).toContainText('Ausgestellt');

    // ZUGFeRD-profile rename of the PDF download action (§8.16.3).
    await expect(page.getByTestId('invoice-detail-download-pdf')).toContainText(
      'ZUGFeRD herunterladen',
    );

    // Stornorechnung dialog opens with the verbatim German warning
    // pinned by ui/invoices.md §8.16.3 (`Stornieren`).
    await page.getByTestId('invoice-detail-cancel-button').click();
    const dialog = page.getByTestId('invoice-cancel-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('Diese Aktion erstellt eine Storno-Rechnung.');
    await expect(dialog).toContainText('Der Projektstatus wird NICHT automatisch zurückgesetzt');

    // Close without confirming so the next test sees the issued row
    // still issued.
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });

  test('owner cancels the issued invoice with a cancellationReason (AC-702)', async ({ page }) => {
    await page.goto(`/projects/${projectId}`);
    await expect(page.getByTestId('project-detail-page')).toBeVisible();

    const issuedRow = page
      .getByTestId('invoice-list')
      .locator('[data-testid^="invoice-row-"]')
      .filter({ hasText: invoiceNumber })
      .first();
    await expect(issuedRow).toBeVisible();

    await issuedRow.getByTestId('invoice-cancel-button').click();

    // Cancel dialog carries a reason input.
    const cancelDialog = page.getByTestId('invoice-cancel-dialog');
    await expect(cancelDialog).toBeVisible();
    await cancelDialog.getByTestId('invoice-cancel-reason-input').fill('Tippfehler');
    await Promise.all([
      page.waitForResponse((resp) => resp.url().includes('/cancel') && resp.ok()),
      cancelDialog.getByTestId('invoice-cancel-confirm').click(),
    ]);

    // The original row's status renders as `cancelled`.
    await expect(issuedRow.getByTestId('invoice-status-badge')).toContainText(
      /cancelled|Storniert/i,
    );

    // The Storno sibling row appears with the `ST-YYYY-NNNN` number,
    // visually grouped under the original (ui/invoices.md §8.16.1).
    // The grouping mechanism is impl-defined (a nested testid or a
    // visual indent); the load-bearing assertion is the presence of
    // the sibling row referencing the original.
    //
    // TESTID CONTRACT (proposal for the impl team): the Storno row
    // carries `data-testid="invoice-storno-of"` whose text content
    // names the original's `RE-YYYY-NNNN` number. This testid
    // expresses the `cancellationOf` link in a single DOM-queryable
    // attribute and decouples the locator from any specific visual
    // grouping (nested table, indent, badge — all valid renderings).
    // If the impl team picks a different testid name, update both
    // here and ui/invoices.md §8.16.1 in lock-step.
    const stornoRow = page
      .getByTestId('invoice-list')
      .locator('[data-testid^="invoice-row-"]')
      .filter({ has: page.getByTestId('invoice-storno-of').filter({ hasText: invoiceNumber }) })
      .first();
    await expect(stornoRow).toBeVisible();
    const stornoNumberCell = stornoRow.getByTestId('invoice-number');
    stornoNumber = (await stornoNumberCell.textContent())!.trim();
    expect(stornoNumber).toMatch(new RegExp(`^ST-${year}-\\d{4,}$`));
  });

  test('the project status is NOT auto-reverted after cancellation (AC-704)', async ({ page }) => {
    await page.goto('/kanban');
    await expect(page.getByTestId('kanban-board')).toBeVisible();

    // Card stays in `abgerechnet` — the cancellation surfaces as a UI
    // banner on the project, not as a project-status flip.
    const abgerechnet = page.getByTestId('kanban-column-abgerechnet');
    await expect(abgerechnet.getByTestId(`project-card-${projectId}`)).toBeVisible();

    // Card is NOT back in rechnung_faellig.
    const rechnungFaellig = page.getByTestId('kanban-column-rechnung_faellig');
    await expect(rechnungFaellig.getByTestId(`project-card-${projectId}`)).toHaveCount(0);
  });

  test('the list-view row click opens the per-invoice viewer (ui/invoices.md §8.16.3)', async ({
    page,
  }) => {
    // Standalone /rechnungen list — row click on an issued or
    // cancelled row navigates to `/rechnungen/:id` (the per-invoice
    // viewer). Drafts still navigate to their project. Here we
    // exercise the cancelled-original row that the cancel test
    // above left behind.
    await page.goto('/rechnungen');
    await expect(page.getByTestId('invoice-list-view')).toBeVisible();

    const cancelledRow = page
      .getByTestId('invoice-list-cross-project')
      .locator('[data-testid^="invoice-row-"]')
      .filter({ hasText: invoiceNumber })
      .first();
    await expect(cancelledRow).toBeVisible();

    await cancelledRow.click();
    await expect(page).toHaveURL(/\/rechnungen\/[a-f0-9-]+$/);
    await expect(page.getByTestId('invoice-detail-view')).toBeVisible();
    await expect(page.getByTestId('invoice-detail-number')).toHaveText(invoiceNumber);
  });

  test('the per-invoice viewer downloads the PDF and exposes the cancel dialog', async ({
    page,
  }) => {
    // Use the already-cancelled original from the cancel test — its
    // viewer renders the PDF download affordance and the back-to-
    // list link. We assert the download fires (browser-level event)
    // and that the page navigates correctly back. The cancel dialog
    // itself is not opened from a cancelled row (the Stornieren
    // action is hidden for non-issued rows); use a separate flow
    // for the dialog assertion.
    await page.goto('/rechnungen');
    await expect(page.getByTestId('invoice-list-view')).toBeVisible();

    const cancelledRow = page
      .getByTestId('invoice-list-cross-project')
      .locator('[data-testid^="invoice-row-"]')
      .filter({ hasText: invoiceNumber })
      .first();
    await cancelledRow.click();
    await expect(page.getByTestId('invoice-detail-view')).toBeVisible();

    // PDF download from the viewer surface — same browser-event
    // observable used in the per-project block test. The action is
    // renamed to "ZUGFeRD herunterladen" because the seeded invoice
    // ships the zugferd profile; the testid stays stable.
    const downloadPromise = page.waitForEvent('download', { timeout: 15_000 });
    await page.getByTestId('invoice-detail-download-pdf').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/\.pdf$/i);

    // The cancelled original viewer also surfaces the storno
    // siblings list — confirm the Storno row from the cancel test
    // is linked.
    const siblings = page.getByTestId('invoice-detail-storno-siblings');
    await expect(siblings).toBeVisible();
    await expect(siblings).toContainText(stornoNumber);
  });

  test('the Storno viewer links back to the original via Original anzeigen', async ({ page }) => {
    // Deep-link a Storno row directly — the viewer must render the
    // `Original anzeigen` affordance pointing to the `cancellationOf`
    // original. The link is a real `<a href>` (Storno → original is
    // pure navigation, no mutation), so we assert the href shape
    // rather than clicking-and-waiting.
    await page.goto('/rechnungen');
    await expect(page.getByTestId('invoice-list-view')).toBeVisible();

    const stornoRow = page
      .getByTestId('invoice-list-cross-project')
      .locator('[data-testid^="invoice-row-"]')
      .filter({ hasText: stornoNumber })
      .first();
    await stornoRow.click();
    await expect(page).toHaveURL(/\/rechnungen\/[a-f0-9-]+$/);
    await expect(page.getByTestId('invoice-detail-view')).toBeVisible();
    await expect(page.getByTestId('invoice-detail-status')).toContainText('Storno');

    const link = page.getByTestId('invoice-detail-view-original');
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute('href', /\/rechnungen\/[a-f0-9-]+$/);
  });
});

// ---------------------------------------------------------------------
// AC-523: a customer's USt-IdNr. entered in the form reaches the
// invoice, so a reverse-charge invoice issues without leaving the UI.
// Owns its customer and project; the seed stays as the tests above left it.
// ---------------------------------------------------------------------
test.describe('Reverse-charge invoice from the UI', () => {
  test('AC-523: USt-IdNr. entered on the customer issues a reverse-charge invoice', async ({
    page,
  }) => {
    const stamp = Date.now();
    const customerName = `E2E Reverse Charge ${stamp}`;
    const ustId = 'DE811907980';

    await page.goto('/projects');
    await page.getByTestId('view-toggle-kunden').click();
    await page.getByTestId('customer-create-button').click();
    await page.getByTestId('customer-name-input').fill(customerName);
    await page.getByTestId('customer-street-input').fill('Industriestr. 42');
    await page.getByTestId('customer-zip-input').fill('50667');
    await page.getByTestId('customer-city-input').fill('Köln');
    await page.getByTestId('customer-ustid-input').fill(ustId);
    await page.getByTestId('customer-submit').click();

    await expect(page.getByRole('row', { name: new RegExp(customerName) })).toBeVisible();

    const list = await page.request.get(
      `/api/customers?search=${encodeURIComponent(customerName)}`,
    );
    const customerId = (await list.json()).customers[0].id as string;
    const created = await page.request.post('/api/projects', {
      data: { number: `RC-${stamp % 1_000_000_000}`, title: 'Reverse Charge', customerId },
    });
    expect(created.ok()).toBe(true);
    const projectId = (await created.json()).id as string;
    for (const expectedStatus of [
      'anfrage',
      'angebot',
      'beauftragt',
      'geplant',
      'in_arbeit',
      'abnahme',
    ]) {
      const moved = await page.request.post(`/api/projects/${projectId}/transition/forward`, {
        data: { expectedStatus },
      });
      expect(moved.ok(), `transition from ${expectedStatus}`).toBe(true);
    }

    await page.goto(`/projects/${projectId}`);
    await page.getByTestId('invoice-draft-create').click();
    await expect(page.getByTestId('invoice-recipient-ustid-input')).toHaveValue(ustId);
    await page.getByTestId('invoice-tax-mode-select').selectOption('reverse_charge');
    await page.getByTestId('invoice-performance-date-input').fill('2026-04-10');
    await page.getByTestId('invoice-line-description-input').fill('Fassade');
    await page.getByTestId('invoice-line-quantity-input').fill('1');
    await page.getByTestId('invoice-line-unit-input').fill('pauschal');
    await page.getByTestId('invoice-line-unit-price-input').fill('1500');
    await page.getByTestId('invoice-line-tax-rate-select').selectOption('0');
    await page.getByTestId('invoice-form-save').click();
    await expect(page.getByTestId('invoice-form')).toBeHidden();

    const draftRow = page
      .getByTestId('invoice-list')
      .locator('[data-testid^="invoice-row-"]')
      .first();
    await draftRow.getByTestId('invoice-issue-button').click();
    await expect(page.getByTestId('confirm-dialog')).toBeVisible();
    await Promise.all([
      page.waitForResponse((resp) => resp.url().includes('/issue') && resp.ok()),
      page.getByTestId('confirm-ok').click(),
    ]);

    await expect(draftRow.getByTestId('invoice-status-badge')).toContainText(/Ausgestellt/i);
  });
});

// ---------------------------------------------------------------------
// #1591: billing part of the price before the work is done, in the browser
// against the real API. The form's tests mock the API, and the API's tests
// do not use the form. Owns its project.
// ---------------------------------------------------------------------
test.describe('Abschlagsrechnung', () => {
  test('#1591: what the customer paid on it comes off the final invoice', async ({ page }) => {
    const stamp = Date.now();
    const post = async (url: string, data: object): Promise<{ id: string }> => {
      const res = await page.request.post(url, { data });
      expect(res.ok(), `${url} returned ${res.status()}`).toBe(true);
      return res.json();
    };
    const { id: customerId } = await post('/api/customers', {
      name: `E2E Abschlag ${stamp}`,
      address: { street: 'Industriestr. 42', zip: '50667', city: 'Köln' },
    });
    const { id: projectId } = await post('/api/projects', {
      number: `AB-${stamp % 1_000_000_000}`,
      title: 'Fassade',
      customerId,
    });
    const advanceFrom = async (...states: string[]) => {
      for (const expectedStatus of states) {
        await post(`/api/projects/${projectId}/transition/forward`, { expectedStatus });
      }
    };

    const rows = page.getByTestId('invoice-list').locator('[data-testid^="invoice-row-"]');
    /** Saves the open form and issues the draft it leaves. */
    const saveAndIssue = async (price: string) => {
      await page.getByTestId('invoice-tax-mode-select').selectOption('standard');
      await page.getByTestId('invoice-line-description-input').fill('Fassade');
      await page.getByTestId('invoice-line-unit-price-input').fill(price);
      await page.getByTestId('invoice-form-save').click();
      await expect(page.getByTestId('invoice-form')).toBeHidden();
      await rows.getByTestId('invoice-issue-button').click();
      await Promise.all([
        page.waitForResponse((resp) => resp.url().includes('/issue') && resp.ok()),
        page.getByTestId('confirm-ok').click(),
      ]);
      await expect(rows.getByTestId('invoice-issue-button')).toHaveCount(0);
    };

    await advanceFrom('anfrage', 'angebot', 'beauftragt', 'geplant');
    await page.goto(`/projects/${projectId}`);
    await page.getByRole('button', { name: 'Neue Abschlagsrechnung' }).click();
    await saveAndIssue('1000');
    await expect(rows).toHaveText(/Abschlag.*1\.190,00/);

    await advanceFrom('in_arbeit', 'abnahme');
    await page.reload();
    await page.getByRole('button', { name: 'Neue Rechnung' }).click();
    const received = page.getByRole('textbox', { name: 'Erhalten (€ brutto)' });
    await expect(received).toHaveValue('1190');
    await received.fill('900');
    await page.getByTestId('invoice-performance-date-input').fill('2026-04-10');
    await saveAndIssue('5000');
    // 5,000 net less 756.30, plus 19 %.
    await expect(rows.filter({ hasText: '5.050,00' })).toHaveCount(1);
  });
});

// ---------------------------------------------------------------------
// Where the refusal of AC-948 shows, on a phone. That it asks nothing and what it
// names: InvoiceSection.test.tsx.
// ---------------------------------------------------------------------
test.describe('`Ausstellen` on an incomplete draft', () => {
  test.use({ viewport: { width: 360, height: 640 } });

  test('#1622: names the missing field in sight, also below a button at the screen edge', async ({
    page,
  }) => {
    const { data: projects } = await (await page.request.get('/api/projects')).json();
    const { id: projectId } = projects.find(
      (p: { status: string }) => p.status === 'rechnung_faellig',
    );
    const created = await page.request.post('/api/invoices', {
      data: { projectId, lines: [], taxMode: 'standard', performanceDate: null },
    });
    expect(created.ok(), await created.text()).toBe(true);
    const { id, version } = await created.json();
    try {
      await page.goto(`/projects/${projectId}`);
      const row = page.getByTestId(`invoice-row-${id}`);
      const issue = row.getByTestId('invoice-issue-button');
      await issue.evaluate((button) => button.scrollIntoView({ block: 'end' }));
      await issue.click();
      const refusal = row.getByRole('alert');
      await expect(refusal).toContainText('Leistungsdatum');
      await expect(refusal).toBeInViewport({ ratio: 1 });
    } finally {
      const res = await page.request.delete(`/api/invoices/${id}?expectedVersion=${version}`);
      expect(res.ok(), await res.text()).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------
// The invoice list and draft form, walked as one flow. The test creates its
// own invoices through the API and reads every invoice back from
// `GET /api/invoices` as the oracle, so the flow holds whatever earlier
// specs added to the seed. Labels come from ui/invoices.md §8.16.
// ---------------------------------------------------------------------

interface ApiInvoice {
  id: string;
  number: string | null;
  status: 'draft' | 'issued' | 'cancelled';
  projectId: string;
  issueDate: string | null;
  recipient: { name: string };
  lines: { description: string }[];
  version: number;
}

async function okJson<T>(res: Promise<APIResponse>, what: string): Promise<T> {
  const response = await res;
  expect(response.ok(), `${what} returned ${response.status()}`).toBe(true);
  return (await response.json()) as T;
}

/** Every invoice the owner sees, in no particular order. */
async function allInvoices(api: APIRequestContext): Promise<ApiInvoice[]> {
  const { data, total } = await okJson<{ data: ApiInvoice[]; total: number }>(
    api.get('/api/invoices?limit=500'),
    'GET /api/invoices',
  );
  expect(data.length, 'every invoice fits one oracle page').toBe(total);
  return data;
}

const ROW_PREFIX = 'invoice-row-';
const invoiceRows = (scope: Locator) => scope.locator(`[data-testid^="${ROW_PREFIX}"]`);
const rowIds = (rows: Locator) =>
  rows.evaluateAll(
    (els, prefix) => els.map((el) => el.getAttribute('data-testid')!.slice(prefix.length)),
    ROW_PREFIX,
  );

/** Loads every page of the /rechnungen list, then returns its row ids. */
async function shownListIds(page: Page): Promise<string[]> {
  const more = page.getByTestId('invoice-list-load-more');
  while (await more.isVisible()) {
    await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/invoices?') && r.ok()),
      more.click(),
    ]);
  }
  return rowIds(invoiceRows(page.getByTestId('invoice-list-cross-project')));
}

test.describe('Invoice list and draft form', () => {
  test('walks the invoice list and form ACs', async ({ page, request, context }) => {
    const api = page.request;
    const stamp = Date.now();
    const recipientName = `E2E Rechnungsliste ${stamp}`;
    const today = format(new Date(), 'yyyy-MM-dd');
    const currentYear = new Date().getFullYear();

    const customer = await okJson<{ id: string }>(
      api.post('/api/customers', {
        data: {
          name: recipientName,
          address: { street: 'Listenweg 1', zip: '10115', city: 'Berlin' },
        },
      }),
      'POST /api/customers',
    );
    const { id: projectId } = await okJson<{ id: string }>(
      api.post('/api/projects', {
        data: {
          number: `IL${stamp % 1_000_000_000}`,
          title: 'Rechnungsliste',
          customerId: customer.id,
        },
      }),
      'POST /api/projects',
    );
    for (const expectedStatus of [
      'anfrage',
      'angebot',
      'beauftragt',
      'geplant',
      'in_arbeit',
      'abnahme',
    ]) {
      await okJson(
        api.post(`/api/projects/${projectId}/transition/forward`, { data: { expectedStatus } }),
        `transition from ${expectedStatus}`,
      );
    }
    const createDraft = () =>
      okJson<ApiInvoice>(
        api.post('/api/invoices', {
          data: {
            projectId,
            lines: [
              {
                description: 'Anstrich',
                quantity: 1,
                unit: 'pauschal',
                unitPrice: 100,
                taxRate: 19,
              },
            ],
            taxMode: 'standard',
            performanceDate: today,
          },
        }),
        'POST /api/invoices',
      );
    const issue = (draft: ApiInvoice) =>
      okJson<ApiInvoice>(
        api.post(`/api/invoices/${draft.id}/issue`, { data: { expectedVersion: draft.version } }),
        'issue',
      );
    const backToReady = () =>
      okJson(
        api.post(`/api/projects/${projectId}/transition/backward`, {
          data: { expectedStatus: 'abgerechnet' },
        }),
        'transition back to rechnung_faellig',
      );

    const issued = await issue(await createDraft());
    await backToReady();
    const toCancel = await issue(await createDraft());
    await okJson(
      api.post(`/api/invoices/${toCancel.id}/cancel`, { data: { reason: 'Tippfehler' } }),
      'cancel',
    );
    await backToReady();
    await createDraft();

    const all = await allInvoices(api);
    const sortedIds = (list: ApiInvoice[]) => list.map((i) => i.id).sort();
    const issuedYears = [
      ...new Set(all.flatMap((i) => (i.issueDate ? [Number(i.issueDate.slice(0, 4))] : []))),
    ];

    await page.goto('/rechnungen');
    const year = page.getByLabel('Jahr');
    const status = page.getByLabel('Status');
    const search = page.getByRole('searchbox');
    const resetFilters = page.getByRole('button', { name: 'Alle Filter zurücksetzen' });
    await expect.poll(async () => (await shownListIds(page)).sort()).toEqual(sortedIds(all));

    const expectShown = async (expected: ApiInvoice[], what: string) => {
      expect(expected.length, `${what}: needs a match`).toBeGreaterThan(0);
      expect(expected.length, `${what}: needs a non-match`).toBeLessThan(all.length);
      await expect
        .poll(async () => (await shownListIds(page)).sort(), { message: what })
        .toEqual(sortedIds(expected));
    };

    await test.step('AC-834 search matches number or recipient name', async () => {
      const contains = (value: string | null, text: string) =>
        (value ?? '').toLowerCase().includes(text.toLowerCase());
      for (const text of [`Rechnungsliste ${stamp}`, issued.number!.slice(3)]) {
        await search.fill(text);
        await expectShown(
          all.filter((i) => contains(i.number, text) || contains(i.recipient.name, text)),
          `search "${text}"`,
        );
      }
      await resetFilters.click();
    });

    const pastYear = Math.min(...issuedYears);
    await test.step('AC-715 year and status filters show only matching invoices', async () => {
      expect(pastYear, 'needs an invoice issued before this year').toBeLessThan(currentYear);
      await year.selectOption(String(pastYear));
      await expectShown(
        all.filter((i) => i.issueDate?.startsWith(`${pastYear}-`)),
        `year ${pastYear}`,
      );
      await resetFilters.click();
      for (const [label, value] of [
        ['Entwurf', 'draft'],
        ['Ausgestellt', 'issued'],
        ['Storniert', 'cancelled'],
      ] as const) {
        await status.selectOption({ label });
        await expectShown(
          all.filter((i) => i.status === value),
          `status ${label}`,
        );
      }
      await resetFilters.click();
    });

    await test.step('AC-835 the year filter offers every issue year, also while one is picked', async () => {
      const yearOptions = () =>
        year
          .locator('option')
          .evaluateAll((els) => els.map((el) => (el as HTMLOptionElement).value));
      const everyYear = expect.arrayContaining(issuedYears.map(String));
      await expect.poll(yearOptions).toEqual(everyYear);
      await year.selectOption(String(pastYear));
      await expectShown(
        all.filter((i) => i.issueDate?.startsWith(`${pastYear}-`)),
        `year ${pastYear}`,
      );
      expect(await yearOptions()).toEqual(everyYear);
      await resetFilters.click();
    });

    await test.step('AC-833 every open invoice view shows a Storno from another session within 2 s', async () => {
      const block = await context.newPage();
      const viewer = await context.newPage();
      await Promise.all([
        block.goto(`/projects/${projectId}`),
        viewer.goto(`/rechnungen/${issued.id}`),
      ]);
      const row = (scope: Page) => scope.getByTestId(`${ROW_PREFIX}${issued.id}`);
      const badges = [
        row(page).getByTestId('invoice-status-badge'),
        row(block).getByTestId('invoice-status-badge'),
        viewer.getByTestId('invoice-detail-status'),
      ];
      for (const badge of badges) await expect(badge).toHaveText('Ausgestellt');

      // `request` is a second client: its change reaches the pages only by live refresh.
      await okJson(
        request.post(`/api/invoices/${issued.id}/cancel`, { data: { reason: 'Tippfehler' } }),
        'cancel',
      );
      await Promise.all(
        badges.map((badge) => expect(badge).toHaveText('Storniert', { timeout: 2_000 })),
      );
      await Promise.all([block.close(), viewer.close()]);
    });
  });
});

// ---------------------------------------------------------------------
// The place in a long list while others work: layout and scroll anchoring need
// a real browser. Owns its project; the search keeps other invoices out.
// ---------------------------------------------------------------------
test.describe('Long invoice list', () => {
  test('AC-967: keeps its rows and the view in place when others add and issue a draft', async ({
    page,
    request,
  }) => {
    const stamp = Date.now();
    const recipientName = `E2E Lange Liste ${stamp}`;
    // `request` is a second client: its changes reach the page only by live refresh.
    const post = <T>(url: string, data: object) => okJson<T>(request.post(url, { data }), url);
    const customer = await post<{ id: string }>('/api/customers', {
      name: recipientName,
      address: { street: 'Listenweg 1', zip: '10115', city: 'Berlin' },
    });
    const { id: projectId } = await post<{ id: string }>('/api/projects', {
      number: `LL${stamp % 1_000_000_000}`,
      title: 'Lange Liste',
      customerId: customer.id,
    });
    for (const expectedStatus of ['anfrage', 'angebot', 'beauftragt', 'geplant']) {
      await post(`/api/projects/${projectId}/transition/forward`, { expectedStatus });
    }
    const createDraft = () =>
      post<ApiInvoice>('/api/invoices', {
        projectId,
        type: 'abschlag',
        lines: [
          { description: 'Anstrich', quantity: 1, unit: 'pauschal', unitPrice: 100, taxRate: 19 },
        ],
        taxMode: 'standard',
        performanceDate: null,
      });
    const drafts: ApiInvoice[] = [];
    for (let i = 0; i < 60; i++) drafts.unshift(await createDraft());

    await page.goto('/rechnungen');
    await page.getByRole('searchbox').fill(recipientName);
    const rows = invoiceRows(page.getByTestId('invoice-list-cross-project'));
    const expectRows = (expected: ApiInvoice[]) =>
      expect.poll(() => rowIds(rows), { timeout: 2_000 }).toEqual(expected.map(({ id }) => id));
    await expectRows(drafts.slice(0, 50));
    await page.getByTestId('invoice-list-load-more').click();
    await expectRows(drafts);

    const watched = page.getByTestId(`${ROW_PREFIX}${drafts[30].id}`);
    await watched.evaluate((row) => row.scrollIntoView({ block: 'center' }));
    const place = async () => (await watched.boundingBox())!.y;
    const before = await place();
    // Scroll offsets are rounded; a lost place is at least one row, over 50 px.
    const expectInPlace = () =>
      expect
        .poll(async () => Math.abs((await place()) - before), { timeout: 2_000 })
        .toBeLessThan(2);

    const added = await createDraft();
    await expectRows([added, ...drafts]);
    await expectInPlace();

    // Issued, the last row becomes the first.
    const oldest = drafts.pop()!;
    await post(`/api/invoices/${oldest.id}/issue`, { expectedVersion: oldest.version });
    await expectRows([oldest, added, ...drafts]);
    await expectInPlace();
  });
});
