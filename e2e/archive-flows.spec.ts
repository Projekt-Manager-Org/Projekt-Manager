import { test, expect, type Page } from '@playwright/test';
import { STRINGS } from '../src/config/strings';

/**
 * E2E Archive flows
 *
 *   - AC-492: "Archivierte einblenden" on the project management view
 *     adds archived projects to the table.
 *   - AC-815: the create form's number check answers "free" for an unused
 *     number and "taken" for an archived project's number.
 *   - AC-534: the customer-delete confirmation dialog names the archived
 *     project count when `archivedProjectCount > 0` (sourced from
 *     GET /api/customers/:id; purge is atomic per AC-531).
 *
 * Serial mode — steps depend on each other's state:
 *   1. Create a customer + two projects under it; archive the first.
 *   2. Toggle the filter — archived project appears/disappears (AC-492).
 *   3. The number check counts the archived project (AC-815).
 *   4. Archive the second project, then delete the customer with the
 *      archived-count warning text and confirm cleanup (AC-534).
 *
 * Seed data assumptions (inherited from auth.setup.ts):
 *   - Logged in as owner — full permissions on projects and customers.
 *
 * The Project Detail Page tests at the end run on projects they create.
 */

test.describe.configure({ mode: 'serial' });

test.describe('Archive flows', () => {
  /** Customer name created fresh for this suite to isolate from other
   *  serial management-flows tests which reuse `E2E Testkunde GmbH`. */
  const archiveCustomerName = 'E2E Archive Testkunde';

  const firstProjectNumber = 'E2E-ARC-001';
  const firstProjectTitle = 'Archive Fixture 1';
  const secondProjectNumber = 'E2E-ARC-002';
  const secondProjectTitle = 'Archive Fixture 2';

  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await expect(page.getByTestId('kanban-board')).toBeVisible();
  });

  // ---------------------------------------------------------------
  // Fixture setup: create customer + two projects; archive the first.
  // ---------------------------------------------------------------
  test('setup: create a dedicated customer and two projects, one archived', async ({ page }) => {
    // Customer
    await page.getByTestId('view-toggle-kunden').click();
    await expect(page.getByTestId('customer-table')).toBeVisible();
    await page.getByTestId('customer-create-button').click();
    await page.getByTestId('customer-name-input').fill(archiveCustomerName);
    await page.getByTestId('customer-submit').click();
    await expect(page.getByText(archiveCustomerName)).toBeVisible();

    // Project 1
    await page.getByTestId('view-toggle-projekte').click();
    await expect(page.getByTestId('project-table')).toBeVisible();
    await page.getByTestId('project-create-button').click();
    await page.getByTestId('project-number-input').fill(firstProjectNumber);
    await page.getByTestId('project-title-input').fill(firstProjectTitle);
    await page.getByTestId('project-customer-select').click();
    // Scope to the dropdown — the customer name can also appear in the
    // projects table for already-created projects under the same customer.
    await page.getByTestId('project-customer-select').getByText(archiveCustomerName).click();
    await page.getByTestId('project-submit').click();
    await expect(page.getByText(firstProjectNumber)).toBeVisible();

    // Project 2
    await page.getByTestId('project-create-button').click();
    await page.getByTestId('project-number-input').fill(secondProjectNumber);
    await page.getByTestId('project-title-input').fill(secondProjectTitle);
    await page.getByTestId('project-customer-select').click();
    // Scope to the dropdown — the customer name can also appear in the
    // projects table for already-created projects under the same customer.
    await page.getByTestId('project-customer-select').getByText(archiveCustomerName).click();
    await page.getByTestId('project-submit').click();
    await expect(page.getByText(secondProjectNumber)).toBeVisible();

    // Archive project 1.
    await page
      .getByRole('row', { name: new RegExp(firstProjectNumber) })
      .getByTestId('project-archive-button')
      .click();
    await Promise.all([
      page.waitForResponse(
        (resp) => resp.url().includes('/api/projects/') && resp.request().method() === 'DELETE',
      ),
      page.getByTestId('confirm-ok').click(),
    ]);
    await expect(page.getByRole('row', { name: new RegExp(firstProjectNumber) })).toHaveCount(0);
  });

  // ---------------------------------------------------------------
  // AC-492: "Archivierte einblenden" toggle includes archived rows.
  // ---------------------------------------------------------------
  test('AC-492: show-archived toggle includes and re-hides archived rows', async ({ page }) => {
    await page.getByTestId('view-toggle-projekte').click();
    await expect(page.getByTestId('project-table')).toBeVisible();

    // Baseline: archived project hidden, active project visible.
    await expect(page.getByRole('row', { name: new RegExp(firstProjectNumber) })).toHaveCount(0);
    await expect(page.getByRole('row', { name: new RegExp(secondProjectNumber) })).toBeVisible();

    // Toggle on — archived row appears.
    await page.getByTestId('project-show-archived-toggle').check();
    await expect(page.getByRole('row', { name: new RegExp(firstProjectNumber) })).toBeVisible();
    await expect(page.getByRole('row', { name: new RegExp(secondProjectNumber) })).toBeVisible();

    // Toggle off — archived row hidden again; active row stays.
    await page.getByTestId('project-show-archived-toggle').uncheck();
    await expect(page.getByRole('row', { name: new RegExp(firstProjectNumber) })).toHaveCount(0);
    await expect(page.getByRole('row', { name: new RegExp(secondProjectNumber) })).toBeVisible();
  });

  // ---------------------------------------------------------------
  // AC-815: the create form's number check, archived projects included.
  // ---------------------------------------------------------------
  test('AC-815: number check answers free for an unused number, taken for an archived one', async ({
    page,
  }) => {
    // A number no project uses, archived ones included.
    const freeNumber = `E2E-FREI-${Date.now().toString(36)}`;
    const lookup = await page.request.get(
      `/api/projects?search=${encodeURIComponent(freeNumber)}&includeArchived=true`,
    );
    expect(lookup.ok(), `GET /api/projects returned ${lookup.status()}`).toBe(true);
    expect((await lookup.json()).data, `${freeNumber} is unused`).toEqual([]);

    await page.getByTestId('view-toggle-projekte').click();
    await expect(page.getByTestId('project-table')).toBeVisible();
    await page.getByTestId('project-create-button').click();
    const number = page.getByTestId('project-number-input');
    const free = page.getByTestId('project-number-available');
    const taken = page.getByTestId('project-number-taken');

    await number.fill(freeNumber);
    await page.getByTestId('project-title-input').focus();
    await expect(free).toBeVisible();
    await expect(taken).toHaveCount(0);

    await number.fill(firstProjectNumber);
    await page.getByTestId('project-title-input').focus();
    await expect(taken).toContainText(firstProjectNumber);
    await expect(free).toHaveCount(0);

    await page.keyboard.press('Escape');
  });

  // ---------------------------------------------------------------
  // AC-534: customer-delete warning surfaces archivedProjectCount.
  // Setup for this test: archive the second project as well, so the
  // customer has 0 active and 2 archived projects — allowed for delete
  // but the dialog must warn.
  // ---------------------------------------------------------------
  test('AC-534: customer delete warns with archived-project count and purges on confirm', async ({
    page,
  }) => {
    // Archive the second project so the customer has only archived projects.
    await page.getByTestId('view-toggle-projekte').click();
    await expect(page.getByTestId('project-table')).toBeVisible();

    const row = page.getByRole('row', { name: new RegExp(secondProjectNumber) });
    await expect(row).toBeVisible();
    await row.getByTestId('project-archive-button').click();
    await Promise.all([
      page.waitForResponse(
        (resp) => resp.url().includes('/api/projects/') && resp.request().method() === 'DELETE',
      ),
      page.getByTestId('confirm-ok').click(),
    ]);
    await expect(page.getByRole('row', { name: new RegExp(secondProjectNumber) })).toHaveCount(0);

    // Now delete the customer. Both projects are archived, so the delete
    // must be allowed (AC-531) but the confirm dialog must warn with the
    // archived count.
    await page.getByTestId('view-toggle-kunden').click();
    await expect(page.getByTestId('customer-table')).toBeVisible();

    const customerRow = page.getByRole('row', { name: new RegExp(archiveCustomerName) });
    await expect(customerRow).toBeVisible();
    // The customer row's delete button lives in the actions cell. Scope to
    // this row so multi-customer tables don't pick the wrong button.
    await customerRow.getByRole('button', { name: /löschen/i }).click();

    const dialog = page.getByTestId('confirm-dialog');
    await expect(dialog).toBeVisible();
    // The warning, with the count: the customer name has a digit of its own.
    await expect(dialog).toContainText(
      STRINGS.customers.deleteWithArchived(archiveCustomerName, 2),
    );
    await expect(dialog).toContainText(/\b2 archivierte/);

    await Promise.all([
      page.waitForResponse(
        (resp) => resp.url().includes('/api/customers/') && resp.request().method() === 'DELETE',
      ),
      page.getByTestId('confirm-ok').click(),
    ]);

    // Customer row gone — atomic purge by AC-531 also removed both archived
    // projects, so this suite leaves the DB clean.
    await expect(page.getByRole('row', { name: new RegExp(archiveCustomerName) })).toHaveCount(0);
  });
});

interface ApiProject {
  number: string;
  title: string;
  siteAddress: { street: string; zip: string; city: string } | null;
}

test.describe('Project Detail Page (owner on fresh projects)', () => {
  const stamp = Date.now() % 1_000_000_000;
  let createdCustomers: string[] = [];
  let createdProjects: string[] = [];

  const createCustomer = async (page: Page, name: string) => {
    const res = await page.request.post('/api/customers', { data: { name } });
    expect(res.status(), await res.text()).toBe(201);
    const id = (await res.json()).id as string;
    createdCustomers.push(id);
    return id;
  };
  const createProject = async (page: Page, suffix: string, data: Record<string, unknown>) => {
    const res = await page.request.post('/api/projects', {
      data: { number: `PD-${stamp}-${suffix}`, title: `Detailseite ${suffix}`, ...data },
    });
    expect(res.status(), await res.text()).toBe(201);
    const id = (await res.json()).id as string;
    createdProjects.push(id);
    return id;
  };
  const fetchProject = async (page: Page, id: string): Promise<ApiProject> => {
    const res = await page.request.get(`/api/projects/${id}`);
    expect(res.ok(), `GET project ${id} returned ${res.status()}`).toBe(true);
    return (await res.json()) as ApiProject;
  };

  test.afterEach(async ({ page }) => {
    // Archive the fixtures, then delete their customers, which purges the
    // archived projects (AC-531): later tests see the board they expect.
    for (const id of createdProjects) {
      const res = await page.request.delete(`/api/projects/${id}`);
      // Soft: a failed cleanup must not mask a failing test. An already
      // archived project answers 404 (AC-826).
      expect.soft([200, 404], `archive ${id}: ${res.status()}`).toContain(res.status());
    }
    for (const id of createdCustomers) {
      const res = await page.request.delete(`/api/customers/${id}`);
      expect.soft(res.ok(), `delete customer ${id}: ${res.status()}`).toBe(true);
    }
    createdProjects = [];
    createdCustomers = [];
  });

  test('AC-207: the panel offers Öffnen, which opens the project page', async ({ page }) => {
    const customerId = await createCustomer(page, `Detail-Kunde ${stamp}`);
    const id = await createProject(page, 'O', { customerId });
    const { number, title } = await fetchProject(page, id);

    await page.goto('/kanban');
    await page.getByTestId(`project-card-${id}`).click();
    const panel = page.getByTestId('detail-panel');
    await expect(panel).toBeVisible();
    await panel.getByRole('button', { name: 'Öffnen', exact: true }).click();

    await expect(page).toHaveURL(new RegExp(`/projects/${id}$`));
    const detail = page.getByTestId('project-detail-page');
    await expect(detail).toBeVisible();
    await expect(detail.getByTestId('project-detail-header')).toContainText(number);
    await expect(detail.getByTestId('project-title-edit')).toHaveValue(title);

    // The panel has closed and leaves nothing over the page: a click on
    // the page lands (Playwright refuses a click another element covers).
    await expect(panel).toHaveCount(0);
    await expect(page.getByTestId('detail-overlay')).toHaveCount(0);
    const trashTab = detail.getByTestId('attachment-tab-papierkorb');
    await trashTab.click();
    await expect(trashTab).toHaveAttribute('aria-selected', 'true');
  });

  // The only test where the app itself sends PATCH /api/projects/:id: the
  // component tests mock the API client, the integration tests skip it.
  test('AC-480, AC-483, AC-484: saves made in the app are stored', async ({ page }) => {
    const customerName = `Baustellen-Kunde ${stamp}`;
    await createCustomer(page, customerName);
    const site = { street: 'Baustellenweg 7', zip: '50667', city: 'Köln' };
    const toggle = page.getByRole('checkbox', {
      name: STRINGS.projects.siteAddressIdenticalToggle,
    });
    /** Runs `action` and returns the server's answer to the save it triggers. */
    const save = async (action: () => Promise<void>) => {
      const [res] = await Promise.all([
        page.waitForResponse(
          (r) =>
            r.request().method() !== 'GET' && new URL(r.url()).pathname.startsWith('/api/projects'),
        ),
        action(),
      ]);
      expect(res.ok(), `${res.url()}: ${res.status()}`).toBe(true);
      return res;
    };

    await page.goto('/');
    await page.getByTestId('view-toggle-projekte').click();
    await page.getByTestId('project-create-button').click();
    await page.getByTestId('project-number-input').fill(`PD-${stamp}-S`);
    await page.getByTestId('project-title-input').fill('Baustelle');
    await page.getByTestId('project-customer-select').click();
    await page.getByTestId('project-customer-select').getByText(customerName).click();
    await toggle.uncheck();
    await page.getByTestId('project-site-street-input').fill(site.street);
    await page.getByTestId('project-site-zip-input').fill(site.zip);
    await page.getByTestId('project-site-city-input').fill(site.city);
    const id = (await (await save(() => page.getByTestId('project-submit').click())).json())
      .id as string;
    createdProjects.push(id);
    expect((await fetchProject(page, id)).siteAddress).toEqual(site);

    // A title edit leaves the site address alone.
    await page.goto(`/projects/${id}`);
    await page.getByTestId('project-title-edit').fill('Neuer Titel');
    await save(() => page.getByTestId('project-title-edit').blur());
    expect(await fetchProject(page, id)).toMatchObject({ title: 'Neuer Titel', siteAddress: site });

    await page.getByTestId('project-detail-site-address-edit').click();
    await toggle.check();
    await save(() => page.getByTestId('project-site-save').click());
    expect((await fetchProject(page, id)).siteAddress).toBeNull();
  });
});
