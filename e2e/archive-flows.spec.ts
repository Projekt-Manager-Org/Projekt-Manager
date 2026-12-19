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
    await expect(dialog).toContainText(STRINGS.customers.deleteWithArchived(2));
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
  customerId: string;
  siteAddress: { street: string; zip: string; city: string } | null;
  plannedStart: string | null;
  plannedEnd: string | null;
  estimatedValue: number | null;
  notes: string | null;
}

test.describe('Project Detail Page (owner on fresh projects)', () => {
  const stamp = Date.now() % 1_000_000_000;
  let createdCustomers: string[] = [];
  let createdProjects: string[] = [];

  const createCustomer = async (page: Page, name: string, extra: Record<string, unknown> = {}) => {
    const res = await page.request.post('/api/customers', { data: { name, ...extra } });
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
      // archived project answers 404 (AC-499).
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

  test('AC-481: adding and removing an assigned worker stores the new assignment', async ({
    page,
  }) => {
    const workers = await page.request.get('/api/workers');
    expect(workers.ok(), `GET /api/workers returned ${workers.status()}`).toBe(true);
    const [a, b] = ((await workers.json()) as { data: { userId: string }[] }).data;
    expect(b, 'needs two active workers').toBeDefined();
    const customerId = await createCustomer(page, `Zuweisungskunde ${stamp}`);
    const id = await createProject(page, 'W', { customerId, assignedWorkerIds: [a.userId] });

    /** Waits for the editor's save of the assignment. */
    const saved = () =>
      page.waitForResponse(
        (r) =>
          r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/projects/${id}`,
      );
    /** The stored assignment, shown by the page after a reload. */
    const expectAssigned = async (userIds: string[]) => {
      await page.reload();
      const chips = page
        .getByTestId('project-detail-assigned-workers')
        .locator('li[data-testid^="worker-chip-"]');
      await expect(chips).toHaveCount(userIds.length);
      for (const userId of userIds) {
        await expect(page.getByTestId(`worker-chip-${userId}`)).toBeVisible();
      }
    };

    await page.goto(`/projects/${id}`);
    await expect(page.getByTestId(`worker-chip-${a.userId}`)).toBeVisible();

    // Adding B keeps A: an editor that sends only the added worker would
    // unassign A.
    await page.getByTestId('worker-editor-add').click();
    const [added] = await Promise.all([
      saved(),
      page.getByTestId(`worker-editor-option-${b.userId}`).click(),
    ]);
    expect(added.ok(), `PATCH ${added.status()}`).toBe(true);
    await expectAssigned([a.userId, b.userId]);

    const [removed] = await Promise.all([
      saved(),
      page.getByTestId(`worker-chip-remove-${a.userId}`).click(),
    ]);
    expect(removed.ok(), `PATCH ${removed.status()}`).toBe(true);
    await expectAssigned([b.userId]);
  });

  test('AC-480: edits on the Project Detail Page are stored', async ({ page }) => {
    const customerId = await createCustomer(page, `Bearbeiten-Kunde ${stamp}`);
    // Undated, so the first start is a start alone.
    const id = await createProject(page, 'E', {
      customerId,
      siteAddress: { street: 'Baustellenweg 9', zip: '50667', city: 'Köln' },
    });
    const before = await fetchProject(page, id);
    await page.goto(`/projects/${id}`);
    await expect(page.getByTestId('project-detail-page')).toBeVisible();

    /** Fills a field, leaves it, and waits for the save that triggers. */
    const edit = async (testId: string, value: string, path = `/api/projects/${id}`) => {
      const field = page.getByTestId(testId);
      await field.fill(value);
      const [res] = await Promise.all([
        page.waitForResponse(
          (r) => r.request().method() !== 'GET' && new URL(r.url()).pathname === path,
        ),
        field.blur(),
      ]);
      expect(res.ok(), `${testId}: ${res.status()}`).toBe(true);
    };
    const dates = `/api/projects/${id}/dates`;
    await edit('project-detail-start', '2027-03-10', dates);
    expect((await fetchProject(page, id)).plannedStart).toBe('2027-03-10');
    await edit('project-detail-end', '2027-03-20', dates);
    await edit('project-title-edit', 'Neuer Titel');
    await edit('project-value-edit', '1234,5');
    await edit('project-notes-input', 'Gerüst bestellt');
    await edit('project-detail-start', '2027-03-01', dates);

    // Each change is stored, and only the change: what the page did not
    // edit keeps its value.
    expect(await fetchProject(page, id)).toMatchObject({
      title: 'Neuer Titel',
      plannedStart: '2027-03-01',
      plannedEnd: '2027-03-20',
      estimatedValue: 1234.5,
      notes: 'Gerüst bestellt',
      siteAddress: before.siteAddress,
      number: before.number,
      customerId: before.customerId,
    });

    // Clearing a date is an edit too.
    await edit('project-detail-end', '', dates);
    expect(await fetchProject(page, id)).toMatchObject({
      plannedStart: '2027-03-01',
      plannedEnd: null,
    });
  });

  test('AC-484, AC-483: the Baustelle toggle decides the stored site address', async ({ page }) => {
    const customerName = `Baustellen-Kunde ${stamp}`;
    // The customer's own address, so a form that saved the toggle's
    // preview as the site would store something the test can see.
    await createCustomer(page, customerName, {
      address: { street: 'Kundenstr. 1', zip: '10115', city: 'Berlin' },
    });
    type Site = { street: string; zip: string; city: string };
    const toggle = page.getByRole('checkbox', {
      name: STRINGS.projects.siteAddressIdenticalToggle,
    });
    /** Toggle off and type a site, or leave the toggle on for `null`. */
    const enterSite = async (site: Site | null) => {
      if (!site) return toggle.check();
      await toggle.uncheck();
      await page.getByTestId('project-site-street-input').fill(site.street);
      await page.getByTestId('project-site-zip-input').fill(site.zip);
      await page.getByTestId('project-site-city-input').fill(site.city);
    };
    /** Creates a project through the create form; returns its id. */
    const createThroughForm = async (suffix: string, site: Site | null) => {
      await page.goto('/');
      await page.getByTestId('view-toggle-projekte').click();
      await page.getByTestId('project-create-button').click();
      await page.getByTestId('project-number-input').fill(`PD-${stamp}-${suffix}`);
      await page.getByTestId('project-title-input').fill(`Baustelle ${suffix}`);
      await page.getByTestId('project-customer-select').click();
      await page.getByTestId('project-customer-select').getByText(customerName).click();
      await enterSite(site);
      const [created] = await Promise.all([
        page.waitForResponse(
          (r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/projects',
        ),
        page.getByTestId('project-submit').click(),
      ]);
      expect(created.status(), await created.text()).toBe(201);
      const id = (await created.json()).id as string;
      createdProjects.push(id);
      return id;
    };
    /** Saves the Baustelle group through the edit dialog. */
    const saveThroughDialog = async (id: string, site: Site | null) => {
      await page.goto(`/projects/${id}`);
      await page.getByTestId('project-detail-site-address-edit').click();
      await enterSite(site);
      const [saved] = await Promise.all([
        page.waitForResponse(
          (r) =>
            r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/projects/${id}`,
        ),
        page.getByTestId('project-site-save').click(),
      ]);
      expect(saved.ok(), `PATCH ${saved.status()}`).toBe(true);
    };
    const storedSite = async (id: string) => (await fetchProject(page, id)).siteAddress;

    const site = { street: 'Baustellenweg 7', zip: '50667', city: 'Köln' };
    const moved = { street: 'Hafenstr. 2', zip: '50668', city: 'Köln' };

    await test.step('AC-484 the create form stores the entered address', async () => {
      const id = await createThroughForm('S', site);
      expect(await storedSite(id)).toEqual(site);

      await test.step('AC-483 the edit dialog with the toggle on stores none', async () => {
        await saveThroughDialog(id, null);
        expect(await storedSite(id)).toBeNull();
      });
      await test.step('AC-484 the edit dialog stores the entered address', async () => {
        await saveThroughDialog(id, moved);
        expect(await storedSite(id)).toEqual(moved);
      });
    });
    await test.step('AC-483 the create form with the toggle on stores none', async () => {
      expect(await storedSite(await createThroughForm('N', null))).toBeNull();
    });
  });
});
