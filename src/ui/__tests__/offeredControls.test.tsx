/**
 * AC-852: a user finds every control and panel they may use (api.md §14.3).
 *
 * <App /> with the real stores and API client; only `fetch` is stubbed. Each
 * row opens a view as a role that may use its controls and names what must be
 * there. The role is the least privileged one, so a control narrowed to a
 * higher role fails here. The controls are written by hand: a new gated
 * control needs its line here.
 *
 * What a user may not do is refused by the server (AC-576); a control shown by
 * mistake is not tested. The navigation: AC-75.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import type { AuthUser } from '@/api/client';
import type { Customer, Project, User } from '@/domain/types';
import type { Invoice } from '@/domain/invoice';
import type { NotificationRule } from '@/domain/notifications';
import type { Role } from '@/config/permissions';
import { App } from '@/App';
import { useAuthStore } from '@/state/authStore';
import { useUIStore } from '@/state/uiStore';

const AT = '2026-04-10T00:00:00Z';
const STAMPS = { createdAt: AT, updatedAt: AT, createdBy: null, updatedBy: null };
const ADDRESS = { street: 'Hauptstr. 1', zip: '10115', city: 'Berlin' };

const CUSTOMER: Customer = {
  ...STAMPS,
  id: 'c-1',
  name: 'Kunde GmbH',
  phone: null,
  email: null,
  address: ADDRESS,
  ustId: null,
  notes: null,
  version: 1,
};

const project = (id: string, overrides: Partial<Project>): Project => ({
  ...STAMPS,
  id,
  number: `P-${id}`,
  title: `Projekt ${id}`,
  status: 'geplant',
  statusChangedAt: AT,
  plannedStart: '2026-05-04',
  plannedEnd: '2026-05-08',
  customerId: CUSTOMER.id,
  customer: CUSTOMER,
  siteAddress: null,
  assignedWorkers: [{ userId: 'u-anna', displayName: 'Anna' }],
  estimatedValue: null,
  notes: null,
  deleted: false,
  ...overrides,
});
const PROJECTS = [
  project('geplant', {}),
  project('faellig', { status: 'rechnung_faellig' }),
  project('archiviert', { deleted: true }),
];

const invoice = (overrides: Partial<Invoice>): Invoice =>
  ({
    ...STAMPS,
    id: 'draft',
    number: null,
    status: 'draft',
    projectId: 'faellig',
    cancellationOf: null,
    issuer: { companyName: 'Test GmbH', address: ADDRESS, taxId: '12/345/67890' },
    recipient: { name: CUSTOMER.name, address: ADDRESS, ustId: null },
    lines: [],
    taxMode: 'standard',
    profile: 'zugferd-en16931',
    totals: { perRate: [], netGrandTotal: 0, taxGrandTotal: 0, grossGrandTotal: 0 },
    issueDate: null,
    performanceDate: '2026-04-10',
    cancellationReason: null,
    renderedPdfBinaryDescriptorId: null,
    projectArchived: false,
    version: 1,
    ...overrides,
  }) as Invoice;
const ISSUED = invoice({
  id: 'issued',
  number: 'RE-2026-0001',
  status: 'issued',
  issueDate: '2026-04-10',
  renderedPdfBinaryDescriptorId: 'pdf-1',
});
const INVOICES = [invoice({}), ISSUED];

const user = (id: string, overrides: Partial<User> = {}): User => ({
  ...STAMPS,
  id,
  username: id,
  displayName: `Name ${id}`,
  roles: ['worker'],
  email: null,
  active: true,
  themePreference: 'system',
  lastLoginAt: null,
  ...overrides,
});
const USERS = [user('aktiv'), user('inaktiv', { active: false })];

const RULE: NotificationRule = {
  ...STAMPS,
  id: 'r-1',
  eventClass: 'project.transition_forward',
  stateFilter: null,
  recipientSpec: { roles: ['owner'], includeAssignedWorkers: false, userIds: [] },
  enabled: true,
};

const PROFILE = {
  id: 'cp-1',
  companyName: 'Muster GmbH',
  address: ADDRESS,
  taxId: '12/345/67890',
  ustId: null,
  iban: null,
  accentColor: null,
  footerText: null,
  defaultTaxMode: 'standard',
  version: 1,
  updatedAt: AT,
  updatedBy: null,
};

const list = <T,>(data: T[]) => ({ data, total: data.length });

/** The server's answers, by path. Any other request stays open. */
const ANSWERS: Record<string, unknown> = {
  '/api/projects': list(PROJECTS),
  ...Object.fromEntries(PROJECTS.map((p) => [`/api/projects/${p.id}`, p])),
  ...Object.fromEntries(
    PROJECTS.flatMap((p) => [
      [`/api/projects/${p.id}/attachments`, { data: [] }],
      [`/api/projects/${p.id}/attachments/trash`, { data: [] }],
    ]),
  ),
  '/api/customers': { customers: [CUSTOMER], total: 1 },
  '/api/customers/c-1': { ...CUSTOMER, archivedProjectCount: 0 },
  '/api/users': { users: USERS, total: USERS.length },
  '/api/workers': { workers: [] },
  '/api/invoices': list(INVOICES),
  '/api/invoices/years': { years: [2026] },
  '/api/invoices/issued': ISSUED,
  '/api/company-profile': PROFILE,
  '/api/notification-rules': list([RULE]),
  '/api/audit': list([]),
  '/api/storage-usage': {
    ready: { plaintext: 1, ciphertext: 1 },
    hidden: { plaintext: 1, ciphertext: 1 },
  },
  '/api/export-jobs': { job: null },
  '/api/import-jobs': { job: null },
  '/api/extract/status': { configured: true },
};

let signedIn: AuthUser;

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input).split('?')[0]!;
      const answer = path === '/api/auth/me' ? { user: signedIn } : ANSWERS[path];
      if (answer === undefined) return new Promise(() => {});
      return new Response(JSON.stringify(answer), {
        headers: { 'Content-Type': 'application/json' },
      });
    }),
  );
});

afterEach(() => {
  useUIStore.setState({ selectedProjectId: null });
  vi.unstubAllGlobals();
});

/** A page load: the session check signs the user in. */
function openAs(role: Role, path: string): void {
  signedIn = { ...user('u-me'), roles: [role], pushMuted: false };
  useAuthStore.setState({ authUser: null, authError: null, sessionChecked: false });
  render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>,
  );
}

const click = async (element: Promise<HTMLElement>) => userEvent.click(await element);
const row = (name: string) => screen.findByRole('cell', { name });

/** A control, by test ID or by what it is called. */
type Control = string | { button: RegExp | string } | { select: string };

interface View {
  view: string;
  role: Role;
  path: string;
  open?: () => Promise<void>;
  shown?: Control[];
  /** Always rendered; read-only without the permission. */
  editable?: string[];
}

const VIEWS: View[] = [
  {
    view: 'the app shell',
    role: 'office',
    path: '/kanban',
    shown: ['extract-button', 'activity-dock', 'storage-usage-badge'],
  },
  {
    view: 'a card on the board',
    role: 'office',
    path: '/kanban',
    shown: ['forward-button-geplant', 'backward-button-geplant'],
  },
  {
    view: 'the side panel of a project',
    role: 'office',
    path: '/kanban',
    open: () => click(screen.findByText('Projekt geplant')),
    shown: ['detail-date-start', 'detail-date-end', 'project-activity-feed'],
  },
  {
    view: 'the project list',
    role: 'office',
    path: '/projects',
    shown: ['project-create-button', 'project-archive-button'],
  },
  {
    view: 'the project list with archived projects',
    role: 'owner',
    path: '/projects',
    open: () => click(screen.findByTestId('project-show-archived-toggle')),
    shown: ['project-purge-button'],
  },
  {
    view: 'a project page',
    role: 'office',
    path: '/projects/geplant',
    shown: [
      'project-detail-archive',
      { button: 'Kunde Bearbeiten' },
      'project-detail-site-address-edit',
      'project-detail-start',
      'project-detail-end',
      'worker-editor-add',
      'worker-chip-remove-u-anna',
      'project-detail-upload-cta',
      'detail-camera-capture',
      'attachment-tab-papierkorb',
      'project-detail-activity-feed',
    ],
    editable: ['project-title-edit', 'project-value-edit', 'project-notes-input'],
  },
  {
    view: 'a project page',
    role: 'worker',
    path: '/projects/geplant',
    shown: ['project-detail-upload-cta', 'detail-camera-capture'],
  },
  {
    view: 'the invoices of a project ready to invoice',
    role: 'office',
    path: '/projects/faellig',
    shown: [
      'invoice-draft-create',
      'invoice-draft-edit',
      'invoice-draft-delete',
      'invoice-issue-button',
      'invoice-cancel-button',
    ],
  },
  {
    view: 'the invoices of a project',
    role: 'bookkeeper',
    path: '/projects/faellig',
    shown: ['invoice-row-issued', 'invoice-download-pdf'],
  },
  {
    view: 'an archived project page',
    role: 'office',
    path: '/projects/archiviert',
    shown: ['project-detail-restore'],
  },
  {
    view: 'an archived project page',
    role: 'owner',
    path: '/projects/archiviert',
    shown: ['project-detail-purge'],
  },
  {
    view: 'the customer list',
    role: 'office',
    path: '/customers',
    shown: ['customer-create-button'],
  },
  {
    view: 'the customer list',
    role: 'owner',
    path: '/customers',
    shown: [{ button: 'Löschen' }],
  },
  {
    view: 'a customer',
    role: 'office',
    path: '/customers',
    open: () => click(row(CUSTOMER.name)),
    shown: ['customer-save'],
    editable: ['customer-name-input', 'customer-street-input', 'customer-notes-input'],
  },
  {
    view: 'the invoice list',
    role: 'bookkeeper',
    path: '/rechnungen',
    shown: ['invoice-row-issued', 'invoice-export-button', 'invoice-download-pdf'],
  },
  {
    view: 'the invoice list',
    role: 'office',
    path: '/rechnungen',
    shown: ['invoice-draft-edit', 'invoice-draft-delete'],
  },
  {
    view: 'the company profile',
    role: 'owner',
    path: '/rechnungen',
    open: () => click(screen.findByText('Firmendaten')),
    shown: ['company-profile-save'],
    editable: ['company-profile-companyName-input'],
  },
  {
    view: 'an invoice',
    role: 'bookkeeper',
    path: '/rechnungen/issued',
    shown: ['invoice-detail-view', 'invoice-detail-download-pdf'],
  },
  {
    view: 'an invoice',
    role: 'office',
    path: '/rechnungen/issued',
    shown: ['invoice-detail-cancel-button'],
  },
  {
    view: 'the user list',
    role: 'owner',
    path: '/users',
    shown: ['user-create-button'],
  },
  {
    view: 'an active user',
    role: 'owner',
    path: '/users',
    open: () => click(row('Name aktiv')),
    shown: [
      'user-panel-displayname-input',
      'user-panel-role-worker',
      'user-email-input',
      'user-reset-pw-button',
      'user-deactivate-button',
      'user-delete-button',
    ],
  },
  {
    view: 'a deactivated user',
    role: 'owner',
    path: '/users',
    open: () => click(row('Name inaktiv')),
    shown: ['user-reactivate-button'],
  },
  {
    view: 'the Daten view',
    role: 'office',
    path: '/daten',
    shown: ['data-export-button', 'daten-storage-row'],
  },
  {
    view: 'the Daten view',
    role: 'owner',
    path: '/daten',
    shown: ['data-import-button'],
  },
  {
    view: 'the Aktivität view',
    role: 'office',
    path: '/audit',
    shown: ['audit-list', { select: 'Name aktiv' }],
  },
  {
    view: 'the notification rules',
    role: 'owner',
    path: '/benachrichtigungen',
    shown: [
      'notification-rule-create-button',
      'notification-rule-edit-button',
      'notification-rule-delete-button',
    ],
  },
];

/** The control, once the view has loaded. */
function find(control: Control): Promise<HTMLElement> {
  if (typeof control === 'string') {
    return screen.findAllByTestId(control).then(([first]) => first!);
  }
  if ('button' in control) return screen.findByRole('button', { name: control.button });
  return screen.findByRole('option', { name: control.select });
}

describe('AC-852: every control and panel a role may use is offered', () => {
  it.each(VIEWS)('$view, for $role', async ({ role, path, open, shown = [], editable = [] }) => {
    openAs(role, path);
    await open?.();

    for (const control of shown) expect(await find(control)).toBeInTheDocument();
    for (const testId of editable) {
      const input = await screen.findByTestId(testId);
      expect(input, testId).toBeEnabled();
      expect(input, testId).not.toHaveAttribute('readonly');
    }
  });
});
