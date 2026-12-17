import {
  test,
  expect,
  type BrowserContext,
  type BrowserContextOptions,
  type Page,
} from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { STORAGE_STATES } from './storage-states';
import { EXPECTED_RESTORE_PHRASE } from '../src/test/seedAssumptions';

/**
 * AC-795: every form field has an accessible name. Each walk opens a view
 * or a state a click opens (dialogs, the detail panel, menus, popovers);
 * on each, axe's `label` rule checks inputs and textareas, `select-name`
 * selects, the `aria-*-field-name` rules fields built from ARIA roles.
 * States the seed does not hold (attachments, an archived project, failed
 * requests) come from stubbed responses or a stubbed browser API. No walk
 * writes data: an API write that no stub answers is blocked and fails the
 * test.
 */

/**
 * Blocks each API request but a GET that no stub of the walk answered,
 * and lists it. Stubs are page routes, which run before this context
 * route. The Vite dev server proxies only `/api` to the backend.
 */
async function blockWrites(context: BrowserContext): Promise<string[]> {
  const blocked: string[] = [];
  await context.route('**/api/**', (route) => {
    const request = route.request();
    if (request.method() === 'GET') return route.fallback();
    blocked.push(`${request.method()} ${new URL(request.url()).pathname}`);
    return route.abort('blockedbyclient');
  });
  return blocked;
}

async function firstId(page: Page, url: string): Promise<string> {
  const res = await page.request.get(url);
  expect(res.ok()).toBe(true);
  const id = ((await res.json()) as { data: { id: string }[] }).data[0]?.id;
  expect(id, `${url} returned no rows`).toBeDefined();
  return id!;
}

type InvoiceRow = { id: string; status: string; projectId: string; cancellationOf: string | null };

async function seededInvoice(
  page: Page,
  what: string,
  match: (row: InvoiceRow) => boolean,
): Promise<InvoiceRow> {
  const res = await page.request.get('/api/invoices?limit=100');
  expect(res.ok()).toBe(true);
  const row = ((await res.json()) as { data: InvoiceRow[] }).data.find(match);
  expect(row, `the seed holds no ${what}`).toBeDefined();
  return row!;
}

/** Answers `url` with the real response, its JSON changed by `edit`. */
async function editJson<T>(
  page: Page,
  url: string | ((url: URL) => boolean),
  edit: (json: T) => T,
): Promise<void> {
  await page.route(url, async (route) => {
    // A write goes on to `blockWrites`: `route.fetch` would send it.
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch();
    await route.fulfill({ response, json: edit((await response.json()) as T) });
  });
}

async function failWith500(page: Page, url: string): Promise<void> {
  await page.route(url, (route) =>
    route.fulfill({ status: 500, json: { code: 'INTERNAL_ERROR', message: 'Serverfehler' } }),
  );
}

/** Extraction reads as configured: the header shows its button. */
async function extractionConfigured(page: Page): Promise<void> {
  await page.route('**/api/extract/status', (route) =>
    route.fulfill({ json: { configured: true } }),
  );
}

/** Two PDF attachments, ready: the binary list shows every row action. */
function pdfAttachments(projectId: string): { data: object[] } {
  return {
    data: [1, 2].map((n) => ({
      id: `00000000-0000-4000-8000-00000000000${n}`,
      projectId,
      status: 'ready',
      kind: 'binary',
      label: 'angebot',
      fileName: `Angebot-${n}.pdf`,
      mimeType: 'application/pdf',
      sizeBytes: 2048,
      originalKey: `mock/${n}`,
      thumbKey: null,
      hasThumbnail: false,
      hiddenAt: null,
      createdAt: new Date().toISOString(),
      createdBy: null,
    })),
  };
}

// Each view with the first element that exists only once its data loaded.
const OWNER_VIEWS: { path: string; loaded: string }[] = [
  { path: '/kanban', loaded: '[data-testid^="project-card-"]' },
  { path: '/calendar', loaded: '[data-testid^="calendar-bar-"]' },
  { path: '/projects', loaded: '[data-testid="project-table"] tbody tr' },
  { path: '/customers', loaded: '[data-testid="customer-table"] tbody tr' },
  { path: '/rechnungen', loaded: '[data-testid^="invoice-row-"]' },
  { path: '/users', loaded: '[data-testid="user-table"] tbody tr' },
  { path: '/daten', loaded: '[data-testid="daten-view"]' },
  // A fresh seed may hold no audit entries yet: the empty state is loaded too.
  {
    path: '/audit',
    loaded:
      '[data-testid="audit-list"] :is([data-testid^="activity-feed-row-"], [data-testid$="empty-state"])',
  },
  { path: '/benachrichtigungen', loaded: '[data-testid^="notification-rule-row-"]' },
];

/**
 * A page or state the walk checks; `open` returns once it is shown. `use`
 * sets the context: a viewport, a device, another role.
 */
type Walk = {
  name: string;
  use?: Pick<BrowserContextOptions, 'viewport' | 'hasTouch' | 'isMobile' | 'storageState'>;
  open: (page: Page) => Promise<void>;
};

/** States a click opens, each read-only: nothing is submitted. */
const OWNER_STATES: Walk[] = [
  {
    name: 'detail panel',
    open: async (page) => {
      await page.goto('/kanban');
      await page.locator('[data-testid^="project-card-"]').first().click();
      await expect(page.getByTestId('detail-panel')).toBeVisible();
      await expect(page.getByTestId('detail-status-badge')).toBeVisible();
    },
  },
  {
    name: 'user menu',
    open: async (page) => {
      await page.goto('/kanban');
      await page.getByTestId('user-menu-trigger').click();
      await expect(page.getByTestId('user-menu-dropdown')).toBeVisible();
    },
  },
  {
    name: 'admin menu',
    open: async (page) => {
      await page.goto('/kanban');
      await page.getByTestId('nav-admin-trigger').click();
      await expect(page.getByRole('menu')).toBeVisible();
    },
  },
  {
    name: 'toast',
    open: async (page) => {
      await page.goto('/kanban');
      // The backup badge answers a click with its status as a toast.
      await page.getByTestId('backup-badge').click();
      const toast = page.locator('[data-testid^="toast-"][role="status"]').first();
      await expect(toast).toBeVisible();
    },
  },
  {
    name: 'project create',
    open: async (page) => {
      await page.goto('/projects');
      await page.getByTestId('project-create-button').click();
      await expect(page.getByTestId('project-customer-select')).toBeVisible();
    },
  },
  {
    name: 'worker filter',
    open: async (page) => {
      await page.goto('/projects');
      await page.getByTestId('worker-filter-toggle').click();
      await expect(page.getByTestId('worker-filter-popover')).toBeVisible();
    },
  },
  {
    name: 'customer create',
    open: async (page) => {
      await page.goto('/customers');
      await page.getByTestId('customer-create-button').click();
      await expect(page.getByTestId('customer-name-input')).toBeVisible();
    },
  },
  {
    name: 'user create',
    open: async (page) => {
      await page.goto('/users');
      await page.getByTestId('user-create-button').click();
      await expect(page.getByTestId('user-username-input')).toBeVisible();
    },
  },
  {
    name: 'user detail',
    open: async (page) => {
      await page.goto('/users');
      await page.locator('[data-testid="user-table"] tbody tr').first().click();
      await expect(page.getByTestId('user-panel-displayname-input')).toBeVisible();
    },
  },
  {
    name: 'user password reset',
    open: async (page) => {
      await page.goto('/users');
      await page.locator('[data-testid="user-table"] tbody tr').first().click();
      await page.getByTestId('user-reset-pw-button').click();
      await expect(page.getByTestId('user-reset-pw-input')).toBeVisible();
    },
  },
  {
    name: 'customer edit',
    open: async (page) => {
      await page.goto('/customers');
      await page.locator('[data-testid="customer-table"] tbody tr').first().click();
      await expect(page.getByTestId('customer-name-input')).toBeVisible();
    },
  },
  {
    name: 'notification rule form',
    open: async (page) => {
      await page.goto('/benachrichtigungen');
      await page.getByTestId('notification-rule-create-button').click();
      await expect(page.getByTestId('notification-rule-event-select')).toBeVisible();
    },
  },
  {
    name: 'confirmation',
    open: async (page) => {
      await page.goto('/benachrichtigungen');
      await page.getByTestId('notification-rule-delete-button').first().click();
      await expect(page.getByTestId('confirm-dialog')).toBeVisible();
    },
  },
  {
    name: 'company profile',
    open: async (page) => {
      await page.goto('/rechnungen');
      await page.getByTestId('company-profile-details').locator('summary').click();
      await expect(page.getByTestId('company-profile-form')).toBeVisible();
    },
  },
  {
    name: 'invoice draft form',
    open: async (page) => {
      await page.goto('/rechnungen');
      await page.getByTestId('invoice-draft-edit').first().click();
      await expect(page.getByTestId('invoice-form')).toBeVisible();
    },
  },
  {
    name: 'storno',
    open: async (page) => {
      const issued = await seededInvoice(page, 'issued invoice', (r) => r.status === 'issued');
      await page.goto(`/rechnungen/${issued.id}`);
      await page.getByTestId('invoice-detail-cancel-button').click();
      await expect(page.getByTestId('invoice-cancel-dialog')).toBeVisible();
    },
  },
  {
    name: 'export',
    open: async (page) => {
      await page.goto('/daten');
      await page.getByTestId('data-export-button').click();
      await expect(page.getByTestId('export-job-dialog')).toBeVisible();
    },
  },
  {
    name: 'import',
    open: async (page) => {
      await page.goto('/daten');
      // The button opens the file picker; a chosen file opens the dialog
      // at its confirmation step, before anything is uploaded.
      const chooser = page.waitForEvent('filechooser');
      await page.getByTestId('data-import-button').click();
      await (
        await chooser
      ).setFiles({
        name: 'export.zip',
        mimeType: 'application/zip',
        buffer: Buffer.from('PK'),
      });
      await expect(page.getByTestId('import-job-phrase-input')).toBeVisible();
    },
  },
  {
    name: 'password change',
    open: async (page) => {
      await page.goto('/kanban');
      await page.getByTestId('user-menu-trigger').click();
      await page.getByTestId('pw-change-button').click();
      await expect(page.getByTestId('pw-change-confirm')).toBeVisible();
    },
  },
  {
    name: 'activity dock',
    open: async (page) => {
      await page.goto('/kanban');
      await page.getByTestId('activity-dock-toggle').click();
      await expect(page.getByTestId('activity-dock-panel')).toBeVisible();
    },
  },
  {
    name: 'site address',
    open: async (page) => {
      await page.goto(`/projects/${await firstId(page, '/api/projects?limit=1')}`);
      await page.getByTestId('project-detail-site-address-edit').click();
      await expect(page.getByTestId('site-address-modal')).toBeVisible();
    },
  },
  {
    name: 'worker picker',
    open: async (page) => {
      await page.goto(`/projects/${await firstId(page, '/api/projects?limit=1')}`);
      await page.getByTestId('worker-editor-add').click();
      await expect(page.getByTestId('worker-editor-options')).toBeVisible();
    },
  },
  {
    name: 'email intake',
    open: async (page) => {
      // The entry shows only while extraction is configured; e2e has no key.
      await extractionConfigured(page);
      await page.goto('/kanban');
      await page.getByTestId('extract-button').click();
      await expect(page.getByTestId('extract-email-input')).toBeVisible();
    },
  },
  {
    name: 'email intake review',
    open: async (page) => {
      await extractionConfigured(page);
      await page.route('**/api/extract', (route) =>
        route.fulfill({
          json: {
            customer: {
              name: 'Kunde',
              phone: null,
              email: null,
              street: null,
              zip: null,
              city: null,
            },
            project: { title: 'Dachrinne', description: null, siteAddress: null },
          },
        }),
      );
      await page.goto('/kanban');
      await page.getByTestId('extract-button').click();
      await page.getByTestId('extract-email-input').fill('Bitte die Dachrinne erneuern.');
      await page.getByTestId('extract-submit').click();
      await expect(page.getByTestId('extract-project-number')).toBeVisible();
    },
  },
  {
    name: 'extraction configured',
    open: async (page) => {
      await extractionConfigured(page);
      await page.goto('/kanban');
      await expect(page.getByTestId('extract-button')).toBeVisible();
    },
  },
  {
    name: 'push menu',
    open: async (page) => {
      // Headless Chromium denies notifications; this browser has not decided.
      await page.addInitScript(() => {
        Object.defineProperty(Notification, 'permission', { get: () => 'default' });
        const registration = { pushManager: { getSubscription: async () => null } };
        Object.defineProperty(Object.getPrototypeOf(navigator.serviceWorker), 'getRegistration', {
          value: async () => registration,
        });
        Object.defineProperty(navigator.serviceWorker, 'ready', {
          get: () => Promise.resolve(registration),
        });
      });
      await page.goto('/kanban');
      await page.getByTestId('user-menu-trigger').click();
      await expect(page.getByTestId('push-opt-in-button')).toBeVisible();
      await expect(page.getByTestId('user-menu-dropdown')).toBeVisible();
    },
  },
  {
    name: 'kanban without dates',
    open: async (page) => {
      await page.goto('/calendar');
      await page.getByTestId('no-dates-counter').click();
      await expect(page.getByTestId('kanban-filter-banner')).toBeVisible();
    },
  },
  {
    name: 'worker filter active',
    open: async (page) => {
      await page.goto('/projects');
      await page.getByTestId('worker-filter-toggle').click();
      await page.getByTestId('worker-filter-option-unassigned').click();
      await page.getByTestId('worker-filter-toggle').click();
      await expect(page.getByTestId('worker-filter-clear')).toBeVisible();
    },
  },
  {
    name: 'worker filter search',
    open: async (page) => {
      // Ten workers bring up the search field.
      await editJson<{ data: { userId: string; displayName: string }[] }>(
        page,
        '**/api/workers',
        (json) => ({
          ...json,
          data: Array.from({ length: 10 }, (_, i) => ({
            userId: json.data[i]?.userId ?? `00000000-0000-4000-8000-0000000001${i}0`,
            displayName: `${json.data[i % json.data.length]!.displayName} ${i + 1}`,
          })),
        }),
      );
      await page.goto('/projects');
      await page.getByTestId('worker-filter-toggle').click();
      await expect(page.getByTestId('worker-filter-search')).toBeVisible();
    },
  },
  {
    name: 'customer picker',
    open: async (page) => {
      await page.goto('/projects');
      await page.getByTestId('project-create-button').click();
      await page.getByTestId('project-customer-select').locator('input').click();
      await expect(page.getByTestId('project-customer-options')).toBeVisible();
    },
  },
  {
    name: 'notification rule suggestions',
    open: async (page) => {
      await page.goto('/benachrichtigungen');
      await page.getByTestId('notification-rule-create-button').click();
      await page.getByTestId('notification-rule-user-search').fill('e');
      await expect(page.getByRole('listbox')).toBeVisible();
    },
  },
  {
    name: 'notification rule recipient',
    open: async (page) => {
      await page.goto('/benachrichtigungen');
      await page.getByTestId('notification-rule-create-button').click();
      // Picking a user only fills the form; nothing is saved.
      await page.getByTestId('notification-rule-user-search').fill('e');
      await page.locator('[data-testid^="notification-rule-user-suggestion-"]').first().click();
      await expect(page.getByRole('listbox')).toBeHidden();
      await expect(
        page.locator('[data-testid^="notification-rule-user-chip-remove-"]'),
      ).toHaveCount(1);
    },
  },
  {
    name: 'company profile invalid',
    open: async (page) => {
      await page.goto('/rechnungen');
      await page.getByTestId('company-profile-details').locator('summary').click();
      // Rejected in the browser: nothing is sent.
      await page.locator('#company-profile-companyName').fill('');
      await page.getByTestId('company-profile-save').click();
      await expect(page.locator('#company-profile-companyName')).toHaveAttribute(
        'aria-invalid',
        'true',
      );
    },
  },
  {
    name: 'company profile fetch error',
    open: async (page) => {
      await failWith500(page, '**/api/company-profile');
      await page.goto('/rechnungen');
      await page.getByTestId('company-profile-details').locator('summary').click();
      await expect(page.getByTestId('company-profile-fetch-error')).toBeVisible();
    },
  },
  {
    name: 'invoice list filtered',
    open: async (page) => {
      const draft = await seededInvoice(page, 'draft invoice', (r) => r.status === 'draft');
      await page.goto(`/rechnungen?projectId=${draft.projectId}`);
      await page.getByTestId('invoice-list-filter-status').selectOption('draft');
      await expect(page.getByTestId('invoice-list-project-chip')).toBeVisible();
    },
  },
  {
    name: 'invoice cancelled',
    open: async (page) => {
      const original = await seededInvoice(
        page,
        'cancelled invoice',
        (r) => r.status === 'cancelled' && r.cancellationOf === null,
      );
      await page.goto(`/rechnungen/${original.id}`);
      await expect(page.getByTestId('invoice-detail-storno-siblings')).toBeVisible();
    },
  },
  {
    name: 'storno invoice',
    open: async (page) => {
      const storno = await seededInvoice(page, 'storno invoice', (r) => r.cancellationOf !== null);
      await page.goto(`/rechnungen/${storno.id}`);
      await expect(page.getByTestId('invoice-detail-view-original')).toBeVisible();
    },
  },
  {
    name: 'project invoice section',
    open: async (page) => {
      const draft = await seededInvoice(page, 'draft invoice', (r) => r.status === 'draft');
      // Issuing answers with the missing company-profile fields; nothing is issued.
      await page.route('**/api/invoices/*/issue', (route) =>
        route.fulfill({
          status: 422,
          json: {
            code: 'COMPANY_PROFILE_REQUIRED',
            message: 'Firmenprofil unvollständig',
            details: { missingFields: ['taxId'] },
          },
        }),
      );
      await page.goto(`/projects/${draft.projectId}`);
      await page.getByTestId('invoice-issue-button').first().click();
      await page.getByTestId('confirm-ok').click();
      await expect(page.getByTestId('invoice-company-profile-required-banner')).toBeVisible();
    },
  },
  {
    name: 'invoice due',
    open: async (page) => {
      await page.goto(
        `/projects/${await firstId(page, '/api/projects?status=rechnung_faellig&limit=1')}`,
      );
      await expect(page.getByTestId('invoice-draft-create')).toBeVisible();
    },
  },
  {
    name: 'attachments',
    open: async (page) => {
      const projectId = await firstId(page, '/api/projects?limit=1');
      await page.route(`**/api/projects/${projectId}/attachments`, (route) =>
        route.fulfill({ json: pdfAttachments(projectId) }),
      );
      await page.goto(`/projects/${projectId}`);
      await page.getByTestId('binary-select-all').check();
      await expect(page.getByTestId('binary-bulk-download')).toBeVisible();
    },
  },
  {
    name: 'attachment trash error',
    open: async (page) => {
      const projectId = await firstId(page, '/api/projects?limit=1');
      await failWith500(page, `**/api/projects/${projectId}/attachments/trash`);
      await page.goto(`/projects/${projectId}`);
      await page.getByTestId('attachment-tab-papierkorb').click();
      await expect(page.getByTestId('papierkorb-retry')).toBeVisible();
    },
  },
  {
    name: 'archived project',
    open: async (page) => {
      const projectId = await firstId(page, '/api/projects?limit=1');
      await editJson<object>(page, `**/api/projects/${projectId}`, (json) => ({
        ...json,
        deleted: true,
      }));
      // The store prefers the list row: an archived project is not listed.
      await editJson<{ data: { id: string }[] }>(
        page,
        (url) => url.pathname === '/api/projects',
        (json) => ({ ...json, data: json.data.filter((p) => p.id !== projectId) }),
      );
      await page.goto(`/projects/${projectId}`);
      await expect(page.getByTestId('project-detail-purge')).toBeVisible();
    },
  },
  {
    name: 'activity log',
    open: async (page) => {
      // A total above the first page brings up "load more".
      await editJson<{ data: object[]; total: number }>(
        page,
        (url) => url.pathname === '/api/audit',
        (json) => ({ ...json, total: json.data.length + 1 }),
      );
      await page.goto('/audit');
      // The default scope lists entries that notify the viewer: none in the seed.
      await page.getByTestId('activity-recipient-toggle').check();
      await expect(page.getByTestId('activity-feed-drawer-toggle').first()).toBeVisible();
    },
  },
  {
    name: 'assigned workers',
    open: async (page) => {
      const res = await page.request.get('/api/projects?limit=100');
      const projects = (await res.json()) as {
        data: { id: string; assignedWorkers: unknown[] | null }[];
      };
      const staffed = projects.data.find((p) => (p.assignedWorkers ?? []).length > 0);
      expect(staffed, 'the seed holds no project with assigned workers').toBeDefined();
      await page.goto(`/projects/${staffed!.id}`);
      await expect(page.locator('[data-testid^="worker-chip-remove-"]').first()).toBeVisible();
    },
  },
  {
    name: 'import confirmed',
    open: async (page) => {
      await page.goto('/daten');
      const chooser = page.waitForEvent('filechooser');
      await page.getByTestId('data-import-button').click();
      await (
        await chooser
      ).setFiles({ name: 'export.zip', mimeType: 'application/zip', buffer: Buffer.from('PK') });
      await page.getByTestId('import-job-phrase-input').fill(EXPECTED_RESTORE_PHRASE);
      await expect(page.getByTestId('import-job-start')).toBeEnabled();
    },
  },
];

const PHONE = { width: 390, height: 844 };
const SIGNED_OUT = { cookies: [], origins: [] };

/** Every walk: the views, the states, and the pages in another context. */
const WALKS: Walk[] = [
  ...OWNER_VIEWS.map((view) => ({
    name: view.path,
    open: async (page: Page) => {
      await page.goto(view.path);
      await expect(page.locator(view.loaded).first()).toBeVisible();
    },
  })),
  {
    name: 'project detail page',
    open: async (page) => {
      await page.goto(`/projects/${await firstId(page, '/api/projects?limit=1')}`);
      await expect(page.getByTestId('project-detail-page')).toBeVisible();
    },
  },
  {
    name: 'invoice detail view',
    open: async (page) => {
      await page.goto(`/rechnungen/${await firstId(page, '/api/invoices?limit=1')}`);
      await expect(page.getByTestId('invoice-detail-view')).toBeVisible();
    },
  },
  ...OWNER_STATES,
  {
    name: '/kanban with collapsed columns',
    // Below 1780 px the board collapses its low-tier columns.
    use: { viewport: { width: 1440, height: 900 } },
    open: async (page) => {
      await page.goto('/kanban');
      await expect(page.locator('[data-testid^="project-card-"]').first()).toBeVisible();
    },
  },
  {
    name: '/projects with the tab bar',
    use: { viewport: PHONE },
    open: async (page) => {
      await page.goto('/projects');
      await expect(page.locator('[data-testid="project-table"] tbody tr').first()).toBeVisible();
    },
  },
  {
    name: 'project detail page with the camera button',
    // A touch device shows the camera button, hidden under a fine pointer.
    use: { viewport: PHONE, hasTouch: true, isMobile: true },
    open: async (page) => {
      await page.goto(`/projects/${await firstId(page, '/api/projects?limit=1')}`);
      await expect(page.getByTestId('detail-camera-capture')).toBeVisible();
    },
  },
  {
    name: '/meine-projekte',
    use: { storageState: STORAGE_STATES.worker },
    open: async (page) => {
      await page.goto('/meine-projekte');
      await expect(page.getByTestId('my-projects-view')).toBeVisible();
    },
  },
  {
    name: 'not-permitted page',
    use: { storageState: STORAGE_STATES.worker },
    open: async (page) => {
      await page.goto('/audit');
      await expect(page.getByTestId('not-permitted-view')).toBeVisible();
    },
  },
  {
    name: 'login screen',
    use: { storageState: SIGNED_OUT },
    open: async (page) => {
      await page.goto('/');
      await expect(page.getByTestId('login-form')).toBeVisible();
    },
  },
  {
    name: 'login error',
    use: { storageState: SIGNED_OUT },
    open: async (page) => {
      // Answered here, so no real failed login counts against the account.
      await page.route('**/api/auth/login', (route) =>
        route.fulfill({
          status: 401,
          contentType: 'application/json',
          body: JSON.stringify({
            code: 'INVALID_CREDENTIALS',
            message: 'Anmeldung fehlgeschlagen',
          }),
        }),
      );
      await page.goto('/');
      await page.getByTestId('login-username').fill('inhaber');
      await page.getByTestId('login-password').fill('falsch');
      await page.getByTestId('login-submit').click();
      await expect(page.getByTestId('login-error')).toBeVisible();
    },
  },
];

test.describe('AC-795: form field names', () => {
  let blocked: string[] = [];
  test.beforeEach(async ({ context }) => {
    blocked = await blockWrites(context);
  });
  test.afterEach(() => {
    expect(blocked, 'API writes no stub answered').toEqual([]);
  });

  for (const walk of WALKS) {
    test.describe(() => {
      test.use(walk.use ?? {});

      test(`AC-795: ${walk.name}`, async ({ page }) => {
        await walk.open(page);
        const results = await new AxeBuilder({ page })
          .withRules(['label', 'select-name', 'aria-input-field-name', 'aria-toggle-field-name'])
          .analyze();
        const unnamed = results.violations.flatMap((v) => v.nodes.map((n) => n.target.join(' ')));
        expect(unnamed, unnamed.join('\n')).toEqual([]);
      });
    });
  }
});
