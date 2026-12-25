import { test, expect, type Page } from '@playwright/test';
import { clickView } from './nav-helpers';
import { STRINGS } from '../src/config/strings';

/**
 * E2E Management flows
 *
 * Covers customer CRUD, project CRUD, user management.
 *
 * Tests run serially because each step depends on the previous:
 *   18. Create customer → 19. Create project referencing that customer →
 *   20. Verify in Kanban → 21. Search and open project → 22. Create user →
 *   23. Deactivate user → 24. Reactivate user
 *
 * Seed data assumptions (inherited from auth.setup.ts):
 *   - User: inhaber / changeme (Thomas Berger, owner)
 *   - Auth storageState consumed from shared setup
 */

test.describe.configure({ mode: 'serial' });

interface ApiAddress {
  street: string;
  zip: string;
  city: string;
}

interface ApiCustomer {
  id: string;
  name: string;
  address: ApiAddress | null;
}

interface ApiProject {
  id: string;
  number: string;
  title: string;
}

async function apiPost<T>(page: Page, url: string, data: object): Promise<T> {
  const res = await page.request.post(url, { data });
  expect(res.ok(), `POST ${url} returned ${res.status()}`).toBe(true);
  return (await res.json()) as T;
}

async function apiGet<T>(page: Page, url: string): Promise<T> {
  const res = await page.request.get(url);
  expect(res.ok(), `GET ${url} returned ${res.status()}`).toBe(true);
  return (await res.json()) as T;
}

async function allCustomers(page: Page): Promise<ApiCustomer[]> {
  return (await apiGet<{ customers: ApiCustomer[] }>(page, '/api/customers')).customers;
}

test.describe('Management flows', () => {
  /** Customer name created in step 18, referenced in step 19. */
  const testCustomerName = 'E2E Testkunde GmbH';

  /** Project number created in step 19, used for search in step 21. */
  const testProjectNumber = 'E2E-001';
  const testProjectTitle = 'Fassadenreinigung E2E-Test';

  /** Username created in step 22, used by the later user steps. */
  const testUsername = 'e2e_worker';
  const testPassword = 'E2eSecure123!';

  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await expect(page.getByTestId('kanban-board')).toBeVisible();
  });

  // ---------------------------------------------------------------
  // Step 18: Create customer
  // AC-518
  // ---------------------------------------------------------------
  test('step 18: navigate to Customer view and create a customer', async ({ page }) => {
    // Navigate to the Customer Management view
    await page.getByTestId('view-toggle-kunden').click();
    await expect(page.getByTestId('customer-table')).toBeVisible();

    // Open create form
    await page.getByTestId('customer-create-button').click();

    // Fill required + optional fields
    await page.getByTestId('customer-name-input').fill(testCustomerName);
    await page.getByTestId('customer-street-input').fill('Industriestr. 42');
    await page.getByTestId('customer-zip-input').fill('50667');
    await page.getByTestId('customer-city-input').fill('Köln');

    await test.step('AC-539 the customer list shows the created customer', async () => {
      await page.getByTestId('customer-submit').click();
      await expect(page.getByTestId('customer-table').getByText(testCustomerName)).toBeVisible();
    });
  });

  // ---------------------------------------------------------------
  // AC-526, AC-519: a row opens the edit form; saving stores the values,
  // an emptied field as empty. Net-zero: the address goes and comes back.
  // ---------------------------------------------------------------
  test('AC-526, AC-519: edit a customer from its row, emptying and refilling the address', async ({
    page,
  }) => {
    await page.getByTestId('view-toggle-kunden').click();
    await expect(page.getByTestId('customer-table')).toBeVisible();
    const row = page.getByRole('row', { name: new RegExp(testCustomerName) });
    await expect(row).toContainText('Köln');

    await page.getByText(testCustomerName).click();
    await expect(page.getByTestId('customer-name-input')).toHaveValue(testCustomerName);
    await page.getByTestId('customer-street-input').fill('');
    await page.getByTestId('customer-zip-input').fill('');
    await page.getByTestId('customer-city-input').fill('');
    await page.getByTestId('customer-save').click();
    await expect(page.getByTestId('customer-save')).toBeHidden();
    await expect(row).not.toContainText('Köln');

    await page.reload();
    await page.getByTestId('view-toggle-kunden').click();
    await expect(row).toBeVisible();
    await expect(row).not.toContainText('Köln');

    await page.getByText(testCustomerName).click();
    await page.getByTestId('customer-street-input').fill('Industriestr. 42');
    await page.getByTestId('customer-zip-input').fill('50667');
    await page.getByTestId('customer-city-input').fill('Köln');
    await page.getByTestId('customer-save').click();
    await expect(page.getByTestId('customer-save')).toBeHidden();
    await expect(row).toContainText('Köln');
  });

  // ---------------------------------------------------------------
  // AC-85: no page load between creating the customer and its project.
  // ---------------------------------------------------------------
  test('AC-85: create a project for a new customer without a page reload', async ({ page }) => {
    const stamp = Date.now();
    const name = `E2E Ohne Reload ${stamp}`;
    const number = `E2E-${stamp % 1_000_000_000}`;
    await page.evaluate(() => {
      (window as unknown as { __sameDocument: boolean }).__sameDocument = true;
    });

    await page.getByTestId('view-toggle-kunden').click();
    await page.getByTestId('customer-create-button').click();
    await page.getByTestId('customer-name-input').fill(name);
    await page.getByTestId('customer-submit').click();
    await expect(page.getByRole('row', { name: new RegExp(name) })).toBeVisible();

    await page.getByTestId('view-toggle-projekte').click();
    await page.getByTestId('project-create-button').click();
    await page.getByTestId('project-number-input').fill(number);
    await page.getByTestId('project-title-input').fill('Ohne Reload');
    await page.getByTestId('project-customer-select').click();
    await page.getByText(name).click();
    await page.getByTestId('project-submit').click();
    await expect(page.getByText(number)).toBeVisible();

    const sameDocument = await page.evaluate(
      () => (window as unknown as { __sameDocument?: boolean }).__sameDocument,
    );
    expect(sameDocument).toBe(true);
  });

  // ---------------------------------------------------------------
  // AC-524, AC-525: the customer list searches and sorts.
  // ---------------------------------------------------------------
  test('AC-524, AC-525: search narrows the customer list; a header click reverses it', async ({
    page,
  }) => {
    await page.getByTestId('view-toggle-kunden').click();
    const rows = page.getByTestId('customer-table').locator('tbody tr');
    await expect(rows.first()).toBeVisible();
    const firstBySortedName = await rows.first().locator('td').first().innerText();
    expect(await rows.count()).toBeGreaterThan(1);

    await page.getByTestId('customer-sort-name').click();
    await expect(rows.first().locator('td').first()).not.toHaveText(firstBySortedName);

    await page.getByTestId('customer-search').fill(testCustomerName.toLowerCase());
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText(testCustomerName);
    await page.getByTestId('customer-search').fill('');
  });

  // ---------------------------------------------------------------
  // AC-535, AC-530: a customer without archived projects is confirmed by
  // name and removed. Net-zero: the customer exists only for this test.
  // ---------------------------------------------------------------
  test('AC-535, AC-530: delete a customer without archived projects', async ({ page }) => {
    const name = `E2E Zum Loeschen ${Date.now()}`;
    await page.getByTestId('view-toggle-kunden').click();
    await page.getByTestId('customer-create-button').click();
    await page.getByTestId('customer-name-input').fill(name);
    await page.getByTestId('customer-submit').click();
    const row = page.getByRole('row', { name: new RegExp(name) });
    await expect(row).toBeVisible();

    await row.getByRole('button', { name: STRINGS.ui.delete }).click();
    await expect(page.getByTestId('confirm-dialog')).toContainText(name);
    await page.getByTestId('confirm-ok').click();
    await expect(row).toHaveCount(0);
  });

  // ---------------------------------------------------------------
  // Step 19: Create project referencing the new customer
  // AC-475
  // ---------------------------------------------------------------
  test('step 19: navigate to Project view and create a project', async ({ page }) => {
    // Navigate to the Project Management view
    await page.getByTestId('view-toggle-projekte').click();
    await expect(page.getByTestId('project-table')).toBeVisible();

    // Open create form
    await page.getByTestId('project-create-button').click();

    // Fill required fields
    await page.getByTestId('project-number-input').fill(testProjectNumber);
    await page.getByTestId('project-title-input').fill(testProjectTitle);

    // Select the customer created in step 18
    await page.getByTestId('project-customer-select').click();
    await page.getByText(testCustomerName).click();

    // Submit
    await page.getByTestId('project-submit').click();

    // Verify the project appears in the table
    await expect(page.getByText(testProjectNumber)).toBeVisible();
    await expect(page.getByText(testProjectTitle)).toBeVisible();
  });

  // ---------------------------------------------------------------
  // Step 20: New project appears in Kanban under first state
  // AC-475
  // ---------------------------------------------------------------
  test('step 20: new project appears in Kanban board under Anfrage', async ({ page }) => {
    // Navigate to Kanban view
    await page.getByTestId('view-toggle-kanban').click();
    await expect(page.getByTestId('kanban-board')).toBeVisible();

    // The new project should be in the Anfrage column (first workflow state)
    const anfrage = page.getByTestId('kanban-column-anfrage');
    await expect(anfrage.getByText(testProjectTitle)).toBeVisible();
  });

  // ---------------------------------------------------------------
  // Step 21: Search the project list and open a project
  // ---------------------------------------------------------------
  test('step 21: search the project list and open a project', async ({ page }) => {
    // Navigate to Project Management view
    await page.getByTestId('view-toggle-projekte').click();
    await expect(page.getByTestId('project-table')).toBeVisible();

    const search = page.getByTestId('project-search');
    const rows = page.getByTestId('project-table').locator('tbody tr');
    await test.step('AC-818 the search shows only projects whose number, title or customer contains the text', async () => {
      // Each text is from inside one field of the step-19 project, so a
      // prefix or whole-value match finds nothing.
      for (const text of [
        testProjectNumber.slice(1, -1),
        testProjectTitle.slice(3, 16),
        testCustomerName.slice(4, 13),
      ]) {
        // From an empty list, so the rows below are this search's.
        await search.fill('E2E kein Treffer');
        await expect(rows).toHaveCount(0);
        await search.fill(text);
        await expect(rows.filter({ hasText: testProjectTitle }), text).toHaveCount(1);
        // Number, title and customer are the first three cells.
        const matched = await rows.evaluateAll((trs) =>
          trs.map((tr) =>
            [...(tr as HTMLTableRowElement).cells]
              .slice(0, 3)
              .map((cell) => cell.textContent ?? '')
              .join('\n'),
          ),
        );
        // Case folding is left open, so a row may match in either case.
        for (const fields of matched) {
          expect(fields.toLowerCase(), text).toContain(text.toLowerCase());
        }
      }
    });

    await test.step('AC-496 clicking a project row opens its Project Detail Page', async () => {
      await rows.filter({ hasText: testProjectTitle }).click();
      await expect(page).toHaveURL(/\/projects\/[^/]+$/);
      const detail = page.getByTestId('project-detail-page');
      await expect(detail.getByTestId('project-detail-header')).toContainText(testProjectNumber);
      await expect(detail.getByTestId('project-title-edit')).toHaveValue(testProjectTitle);
    });
  });

  // ---------------------------------------------------------------
  // Step 22: Create a user with worker role
  // AC-63
  // ---------------------------------------------------------------
  test('step 22: navigate to User view and create a worker user', async ({ page }) => {
    // Navigate to the User Management view
    await clickView(page, 'benutzer');
    await expect(page.getByTestId('user-table')).toBeVisible();

    // Open create form
    await page.getByTestId('user-create-button').click();

    // Fill fields
    await page.getByTestId('user-username-input').fill(testUsername);
    await page.getByTestId('user-displayname-input').fill('E2E Testarbeiter');
    await page.getByTestId('user-password-input').fill(testPassword);
    await page.getByTestId('user-password-confirm-input').fill(testPassword);
    await page.getByTestId('user-role-worker').check();

    // Submit
    await page.getByTestId('user-submit').click();

    // Verify the user appears in the table — anchor on the unique
    // username so the row-lookup doesn't depend on the display-name
    // copy (which is brittle if a future test reuses similar labels).
    await expect(page.getByText(testUsername)).toBeVisible();
  });

  // ---------------------------------------------------------------
  // Step 23: Deactivate user — verify can't log in
  // AC-555
  // ---------------------------------------------------------------
  test('step 23: deactivate user and verify login is blocked', async ({ page, browser }) => {
    // Navigate to User Management
    await clickView(page, 'benutzer');
    await expect(page.getByTestId('user-table')).toBeVisible();

    // Find and deactivate the test user
    const userRow = page.getByText('E2E Testarbeiter');
    await userRow.click();
    await page.getByTestId('user-deactivate-button').click();

    // Confirm deactivation — wait for the API response so the DB state
    // is settled before we verify login behavior in a fresh context.
    const confirmDialog = page.getByTestId('confirm-dialog');
    await expect(confirmDialog).toBeVisible();
    await Promise.all([
      page.waitForResponse((resp) => resp.url().includes('/deactivate') && resp.ok()),
      page.getByTestId('confirm-ok').click(),
    ]);

    // Verify in a separate browser context that the deactivated user can't log in
    const freshContext = await browser.newContext({
      storageState: { cookies: [], origins: [] },
      viewport: { width: 1920, height: 1080 },
    });
    const freshPage = await freshContext.newPage();
    try {
      await freshPage.goto('/');
      await freshPage.getByTestId('login-username').fill(testUsername);
      await freshPage.getByTestId('login-password').fill(testPassword);
      await freshPage.getByTestId('login-submit').click();

      // Should see error, NOT the Kanban board
      await expect(freshPage.getByTestId('login-error')).toBeVisible();
      await expect(freshPage.getByTestId('kanban-board')).not.toBeVisible();
    } finally {
      await freshContext.close();
    }
  });

  // ---------------------------------------------------------------
  // Step 24: Reactivate user — verify can log in again
  // AC-66
  // ---------------------------------------------------------------
  test('step 24: reactivate user and verify login works', async ({ page, browser }) => {
    // Navigate to User Management
    await clickView(page, 'benutzer');
    await expect(page.getByTestId('user-table')).toBeVisible();

    // Find and reactivate the test user
    const userRow = page.getByText('E2E Testarbeiter');
    await userRow.click();
    await page.getByTestId('user-reactivate-button').click();

    // Confirm reactivation
    const confirmDialog = page.getByTestId('confirm-dialog');
    await expect(confirmDialog).toBeVisible();
    // Wait for the reactivation API to complete before verifying login —
    // without this, the fresh context can race the async handler and
    // attempt login while the user is still deactivated in the DB.
    const [reactivateResponse] = await Promise.all([
      page.waitForResponse((resp) => resp.url().includes('/reactivate') && resp.ok()),
      page.getByTestId('confirm-ok').click(),
    ]);
    expect(reactivateResponse.ok()).toBe(true);

    // Verify the user can log in from a separate browser context
    const freshContext = await browser.newContext({
      storageState: { cookies: [], origins: [] },
      viewport: { width: 1920, height: 1080 },
    });
    const freshPage = await freshContext.newPage();
    try {
      await freshPage.goto('/');
      await freshPage.getByTestId('login-username').fill(testUsername);
      await freshPage.getByTestId('login-password').fill(testPassword);
      await freshPage.getByTestId('login-submit').click();

      // Worker landing is /meine-projekte (the personal list).
      await expect(freshPage.getByTestId('my-projects-view')).toBeVisible();
    } finally {
      await freshContext.close();
    }
  });

  // ---------------------------------------------------------------
  // Mitarbeiter (assignee) filter on the project management page.
  // Drives the popover that wraps GET /api/workers + the
  // assignedWorkerIds / includeUnassigned query params on
  // GET /api/projects. Two flows: (1) filter narrows to one
  // worker, (2) "Nicht zugewiesen" ORs in unassigned projects.
  //
  // Assertions are anchored on "every visible row matches the
  // selection" rather than on absolute counts — earlier serial
  // tests mutate the seed (create / edit / archive), so a fixed
  // count would be brittle. The seeded worker `Jan Nowak` is the
  // assignment anchor: stable across the suite because no test
  // touches his assignments.
  // ---------------------------------------------------------------
  test('AC-495: Mitarbeiter filter narrows the list to the selected worker', async ({ page }) => {
    await page.getByTestId('view-toggle-projekte').click();
    await expect(page.getByTestId('project-table')).toBeVisible();

    await page.getByTestId('worker-filter-toggle').click();
    await expect(page.getByTestId('worker-filter-popover')).toBeVisible();

    // Pick Jan Nowak — the seed assigns him to several projects, so the
    // resulting list is non-empty even after earlier serial tests have
    // touched the seed.
    const janOption = page.getByTestId('worker-filter-popover').getByText('Jan Nowak');
    await janOption.click();

    // Toggle button label flips to "Mitarbeiter (1)" with the count.
    await expect(page.getByTestId('worker-filter-toggle')).toContainText('Mitarbeiter (1)');

    // Close the popover so the table is the only visible source of
    // worker-name text — otherwise the popover's option labels would
    // also satisfy the row-cell assertions below.
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('worker-filter-popover')).toBeHidden();

    const rows = page.getByTestId('project-table').locator('tbody tr');
    await expect(rows.first()).toBeVisible();

    // Every visible row must show Jan Nowak in the Mitarbeiter cell.
    // The cell is the 4th td (Nummer / Titel / Kunde / Mitarbeiter).
    const workerCells = rows.locator('td:nth-child(4)');
    const count = await workerCells.count();
    expect(count).toBeGreaterThan(0);
    for (let i = 0; i < count; i++) {
      await expect(workerCells.nth(i)).toContainText('Jan Nowak');
    }
  });

  test('AC-495: Mitarbeiter filter ORs in unassigned projects via "Nicht zugewiesen"', async ({
    page,
  }) => {
    await page.getByTestId('view-toggle-projekte').click();
    await expect(page.getByTestId('project-table')).toBeVisible();

    await page.getByTestId('worker-filter-toggle').click();
    await page.getByTestId('worker-filter-popover').getByText('Jan Nowak').click();
    // Capture the Jan-only count so we can assert the union grows.
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('worker-filter-popover')).toBeHidden();
    const rows = page.getByTestId('project-table').locator('tbody tr');
    const janOnlyCount = await rows.count();

    // Re-open the popover and add the unassigned branch.
    await page.getByTestId('worker-filter-toggle').click();
    await page.getByTestId('worker-filter-option-unassigned').getByRole('checkbox').check();
    await expect(page.getByTestId('worker-filter-toggle')).toContainText('Mitarbeiter (2)');
    await page.keyboard.press('Escape');

    // `locator.count()` is a one-shot read with no auto-retry, and the
    // toggle's own label updates before the table re-renders — so a
    // bare count here races the re-render and returns the Jan-only rows
    // (both counts 4, union "not greater"). `expect.poll` retries the
    // read until the union lands. The Jan-only count above is shielded
    // by the `toBeHidden()` wait preceding it.
    await expect.poll(() => rows.count()).toBeGreaterThan(janOnlyCount);

    // Every row matches Jan Nowak OR has an empty workers cell ("—").
    const workerCells = rows.locator('td:nth-child(4)');
    const total = await workerCells.count();
    for (let i = 0; i < total; i++) {
      const text = (await workerCells.nth(i).textContent())?.trim() ?? '';
      expect(text === '—' || text.includes('Jan Nowak')).toBe(true);
    }
  });

  // ---------------------------------------------------------------
  // The project create form and the project list, on fixtures created
  // here, so each case exists whatever earlier tests did.
  // ---------------------------------------------------------------
  test('walks the project form and list ACs', async ({ page }) => {
    const stamp = Date.now() % 1_000_000_000;

    // AC-819: four projects in a different order for each sortable column
    // and direction, so either direction identifies the column. The planned
    // start and the estimated value each leave one empty, which sorts last
    // both ways (ui/management.md §8.8.1).
    // `steps` forward transitions put a project at that workflow position
    // (spec index.md, the state table); Abnahme makes workflow order differ
    // from both key and label order.
    const sortTag = `SO${stamp}`;
    const sortFixtures = [
      { key: 'a', title: 'b', customer: 'b', steps: 1, plannedStart: null, estimatedValue: 100 },
      {
        key: 'd',
        title: 'a',
        customer: 'c',
        steps: 2,
        plannedStart: '2031-05-02',
        estimatedValue: 300,
      },
      {
        key: 'c',
        title: 'd',
        customer: 'd',
        steps: 0,
        plannedStart: '2031-05-04',
        estimatedValue: 200,
      },
      {
        key: 'b',
        title: 'c',
        customer: 'a',
        steps: 5,
        plannedStart: '2031-05-03',
        estimatedValue: null,
      },
    ].map((f) => ({
      ...f,
      number: `${sortTag}-${f.key}`,
      title: `Sortierung ${f.title}`,
      customer: `Sortkunde ${stamp} ${f.customer}`,
    }));
    const workflow = ['anfrage', 'angebot', 'beauftragt', 'geplant', 'in_arbeit'];
    for (const f of sortFixtures) {
      const c = await apiPost<ApiCustomer>(page, '/api/customers', { name: f.customer });
      const p = await apiPost<ApiProject>(page, '/api/projects', {
        number: f.number,
        title: f.title,
        customerId: c.id,
        plannedStart: f.plannedStart,
        estimatedValue: f.estimatedValue,
      });
      for (const expectedStatus of workflow.slice(0, f.steps)) {
        const res = await page.request.post(`/api/projects/${p.id}/transition/forward`, {
          data: { expectedStatus },
        });
        expect(res.ok(), `transition of ${f.number} ${res.status()}`).toBe(true);
      }
    }

    await page.getByTestId('view-toggle-projekte').click();
    await expect(page.getByTestId('project-table')).toBeVisible();

    await test.step('AC-819 a header click sorts the project list by its column', async () => {
      type SortFixture = (typeof sortFixtures)[number];
      const columns: [string, (f: SortFixture) => string | number | null][] = [
        ['project-sort-number', (f) => f.number],
        ['project-sort-title', (f) => f.title],
        ['project-sort-customer', (f) => f.customer],
        ['project-sort-status', (f) => f.steps],
        ['project-sort-dates', (f) => f.plannedStart],
        ['project-sort-value', (f) => f.estimatedValue],
      ];
      const order = (value: (f: SortFixture) => string | number | null, dir: 1 | -1) => {
        const filled = sortFixtures.filter((f) => value(f) !== null);
        filled.sort((a, b) => {
          const x = value(a)!;
          const y = value(b)!;
          const cmp =
            typeof x === 'number' && typeof y === 'number'
              ? x - y
              : String(x).localeCompare(String(y));
          return cmp * dir;
        });
        return [...filled, ...sortFixtures.filter((f) => value(f) === null)].map((f) => f.number);
      };

      const stored = (await apiGet<{ data: ApiProject[] }>(page, '/api/projects')).data.filter(
        (p) => p.number.startsWith(sortTag),
      );
      expect(stored).toHaveLength(sortFixtures.length);
      await page.getByTestId('project-search').fill(sortTag);
      const numberCells = page.getByTestId('project-table').locator('tbody tr td:first-child');
      await expect(numberCells).toHaveCount(sortFixtures.length);
      const shown = async () => (await numberCells.allTextContents()).map((t) => t.trim());
      const same = (a: string[], b: string[]) => a.join('\n') === b.join('\n');
      for (const [testId, value] of columns) {
        // The spec leaves the direction open.
        await page.getByTestId(testId).click();
        await expect
          .poll(
            async () => {
              const rows = await shown();
              return same(rows, order(value, 1)) || same(rows, order(value, -1));
            },
            { message: `${testId} sorts by the column` },
          )
          .toBe(true);
      }
    });
  });

  // ---------------------------------------------------------------
  // The customer create form, on customers created here; the API is the
  // oracle for what is stored.
  // ---------------------------------------------------------------
  test('walks the customer create form ACs', async ({ page }) => {
    const stamp = Date.now() % 1_000_000_000;
    const token = `Qx${stamp}`;
    const alpha = await apiPost<ApiCustomer>(page, '/api/customers', {
      name: `Kunde ${token} Alpha`,
      address: { street: 'Domplatz 1', zip: '50667', city: 'Köln' },
    });
    await apiPost(page, '/api/customers', { name: `Kunde ${token} Beta` });
    // A near miss the list must leave out.
    await apiPost(page, '/api/customers', { name: `Kunde Qy${stamp} Gamma` });

    const nameInput = page.getByTestId('customer-name-input');
    const dropdown = page.getByTestId('customer-match-dropdown');
    const listed = dropdown.locator('[data-testid^="customer-match-"]');
    const submit = page.getByTestId('customer-submit');
    const creates: string[] = [];
    page.on('request', (r) => {
      if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/customers') {
        creates.push(r.url());
      }
    });

    await page.getByTestId('view-toggle-kunden').click();
    await expect(page.getByTestId('customer-table')).toBeVisible();

    await test.step('AC-527 the create form lists the customers whose name contains the typed text, in any case', async () => {
      const typed = `qX${stamp}`;
      const expected = (await allCustomers(page)).filter((c) =>
        c.name.toLowerCase().includes(typed.toLowerCase()),
      );
      expect(expected.length, 'customers matching the text').toBeGreaterThan(0);
      await page.getByTestId('customer-create-button').click();
      await nameInput.fill(typed);
      await expect(listed).toHaveCount(expected.length);
      for (const c of expected)
        await expect(dropdown.getByTestId(`customer-match-${c.id}`)).toBeVisible();
    });

    await test.step("AC-528 picking a listed customer closes the create form and opens that customer's edit form", async () => {
      await dropdown.getByTestId(`customer-match-${alpha.id}`).click();
      await expect(submit).toHaveCount(0);
      await expect(page.getByTestId('customer-save')).toBeVisible();
      await expect(nameInput).toHaveValue(alpha.name);
      await expect(page.getByTestId('customer-street-input')).toHaveValue(alpha.address!.street);
      await expect(page.getByTestId('customer-city-input')).toHaveValue(alpha.address!.city);
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('customer-save')).toHaveCount(0);
    });

    await test.step('AC-529 a failed name search lists nothing, shows no error, and the form keeps working', async () => {
      await page.getByTestId('customer-create-button').click();
      await nameInput.fill(`Kunde ${token}`);
      await expect(listed.first()).toBeVisible();

      let failures = 0;
      const isSearch = (url: URL) =>
        url.pathname === '/api/customers' && url.searchParams.has('search');
      await page.route(isSearch, (route) => {
        failures++;
        return route.fulfill({
          status: 500,
          json: { code: 'SERVER_ERROR', message: STRINGS.errors.serverError },
        });
      });
      try {
        const name = `Kunde ${token} Neu`;
        await nameInput.fill(name);
        await expect.poll(() => failures, 'the search failed').toBeGreaterThan(0);
        await expect(dropdown).toHaveCount(0);
        await expect(page.getByText(STRINGS.errors.serverError)).toHaveCount(0);
        await submit.click();
        await expect(submit).toHaveCount(0);
        const stored = (await allCustomers(page)).filter((c) => c.name === name);
        expect(stored).toHaveLength(1);
      } finally {
        await page.unroute(isSearch);
      }
    });

    await test.step('AC-536 a listed name is created only after "Trotzdem erstellen"; cancelling creates nothing', async () => {
      const sameName = async () =>
        (await allCustomers(page)).filter(
          (c) => c.name.trim().toLowerCase() === alpha.name.toLowerCase(),
        ).length;
      expect(await sameName()).toBe(1);
      const dialog = page.getByTestId('confirm-dialog');

      await page.getByTestId('customer-create-button').click();
      await nameInput.fill(`  ${alpha.name.toUpperCase()}  `);
      await expect(dropdown.getByTestId(`customer-match-${alpha.id}`)).toBeVisible();
      const createsBefore = creates.length;
      await nameInput.press('Enter');
      await expect(dialog).toBeVisible();
      await dialog.getByTestId('confirm-cancel').click();
      await expect(dialog).toHaveCount(0);
      await expect(submit).toBeEnabled();
      expect(creates.slice(createsBefore)).toEqual([]);
      expect(await sameName()).toBe(1);

      await nameInput.press('Enter');
      await expect(dialog.getByTestId('confirm-ok')).toHaveText('Trotzdem erstellen');
      await dialog.getByTestId('confirm-ok').click();
      await expect(submit).toHaveCount(0);
      expect(await sameName()).toBe(2);
    });
  });
});
