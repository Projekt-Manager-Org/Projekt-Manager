/**
 * <App /> with the real routes, stores and API client, for component tests that
 * need a whole view; only the network is stubbed. Records are written by hand.
 */

import { vi } from 'vitest';
import { render } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import type { AuthUser } from '@/api/client';
import type { Customer, Project, User } from '@/domain/types';
import type { Invoice } from '@/domain/invoice';
import type { NotificationRule } from '@/domain/notifications';
import type { Role } from '@/config/permissions';
import { APP_ROUTES } from '@/router';
import { useAuthStore } from '@/state/authStore';
import { stubStorage, type StoragePut } from './stubbedStorage';

const AT = '2026-04-10T00:00:00Z';
const STAMPS = { createdAt: AT, updatedAt: AT, createdBy: null, updatedBy: null };
export const ADDRESS = { street: 'Hauptstr. 1', zip: '10115', city: 'Berlin' };

export const CUSTOMER: Customer = {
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
export const PROJECTS = [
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
    type: 'final',
    deductions: [],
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
export const ISSUED = invoice({
  id: 'issued',
  number: 'RE-2026-0001',
  status: 'issued',
  issueDate: '2026-04-10',
  renderedPdfBinaryDescriptorId: 'pdf-1',
});
export const DRAFT = invoice({});
const INVOICES = [DRAFT, ISSUED];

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
export const USERS = [
  user('aktiv', { email: 'aktiv@firma.de', roles: ['worker', 'office'] }),
  user('inaktiv', { active: false }),
];

const RULE: NotificationRule = {
  ...STAMPS,
  id: 'r-1',
  eventClass: 'project.transition_forward',
  stateFilter: null,
  recipientSpec: { roles: ['owner'], includeAssignedWorkers: false, userIds: [] },
  enabled: true,
};

export const PROFILE = {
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

export const NEXT_NUMBER = '2026-020';

/**
 * The answers to a GET, by path: a body, a whole response, or a function that
 * gives one for each request. Any other GET stays open.
 */
const ANSWERS: Record<string, unknown> = {
  '/api/projects': list(PROJECTS),
  '/api/projects/next-number': { number: NEXT_NUMBER },
  '/api/projects/unread': { projectIds: [] },
  ...Object.fromEntries(PROJECTS.map((p) => [`/api/projects/${p.id}`, p])),
  ...Object.fromEntries(
    PROJECTS.flatMap((p) => [
      [`/api/projects/${p.id}/attachments`, { data: [] }],
      [`/api/projects/${p.id}/attachments/trash`, { data: [] }],
      [`/api/projects/${p.id}/messages`, { data: [] }],
    ]),
  ),
  '/api/customers': { customers: [CUSTOMER], total: 1 },
  '/api/customers/c-1': { ...CUSTOMER, archivedProjectCount: 0 },
  '/api/users': { users: USERS, total: USERS.length },
  '/api/users/aktiv': { ...USERS[0], assignedProjectCount: 0 },
  '/api/workers': list([]),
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
  '/api/extract/status': { configured: true },
};

let signedIn: AuthUser;

/**
 * Stubs the network. `write` answers every change, given its body; without it a
 * change stays open. `put` answers the transfers to object storage instead.
 * A saved project is in the project list from then on, unless a function gives
 * that list.
 * Returns the changes sent, as `<method> <path>`.
 */
export function stubServer({
  answers = {},
  write,
  put,
}: {
  answers?: Record<string, unknown>;
  write?: (body: Record<string, unknown>) => Response | Promise<Response>;
  put?: StoragePut;
} = {}): string[] {
  const all: Record<string, unknown> = { ...ANSWERS, ...answers };
  const changes: string[] = [];
  const saved = new Map<string, Project>();
  stubStorage((url, ...transfer) => {
    changes.push(`PUT ${url}`);
    if (put) return put(url, ...transfer);
    return Promise.resolve(write?.({}) ?? new Promise<Response>(() => {}));
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input).split('?')[0]!;
      const method = init?.method ?? 'GET';
      if (method !== 'GET') {
        changes.push(`${method} ${path}`);
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
        const response = await (write?.(body) ?? new Promise<Response>(() => {}));
        if (method === 'PATCH' && path.startsWith('/api/projects/') && response.ok) {
          const project = (await response.clone().json()) as Project;
          saved.set(project.id, project);
        }
        return response;
      }
      const stubbed = path === '/api/auth/me' ? { user: signedIn } : all[path];
      const answer = typeof stubbed === 'function' ? await stubbed() : stubbed;
      if (answer === undefined) return new Promise(() => {});
      if (answer instanceof Response) return answer.clone();
      if (path === '/api/projects' && stubbed === answer) {
        const { data } = answer as { data: Project[] };
        return new Response(JSON.stringify(list(data.map((p) => saved.get(p.id) ?? p))));
      }
      return new Response(JSON.stringify(answer), {
        headers: { 'Content-Type': 'application/json' },
      });
    }),
  );
  return changes;
}

/**
 * A page load: the session check signs the user in. `before` is the page the
 * browser's Back leads to: `router.navigate(-1)`.
 */
export function openAs(role: Role, path: string, before: string[] = []) {
  signedIn = { ...user('u-me'), roles: [role], pushMuted: false };
  useAuthStore.setState({ authUser: null, authError: null, sessionChecked: false });
  const router = createMemoryRouter(APP_ROUTES, { initialEntries: [...before, path] });
  render(<RouterProvider router={router} />);
  return router;
}

/** Whether the browser would ask before a reload: a listener refuses the event. */
export function reloadAsks(): boolean {
  return !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
}
