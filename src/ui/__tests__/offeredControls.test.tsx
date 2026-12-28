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
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Role } from '@/config/permissions';
import { useUIStore } from '@/state/uiStore';
import { CUSTOMER, openAs, stubServer } from '@/test/stubbedApp';

beforeEach(() => {
  stubServer();
});

afterEach(() => {
  useUIStore.setState({ selectedProjectId: null });
  vi.unstubAllGlobals();
});

const click = async (element: Promise<HTMLElement>) => userEvent.click(await element);
const row = (name: string) => screen.findByRole('cell', { name });

/** A control, by test ID or by what it is called. */
type Control = string | { button: string } | { link: string } | { select: string };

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
    shown: ['detail-dates-edit', 'project-activity-feed'],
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
      'project-detail-customer-edit',
      { link: 'Kundendaten öffnen' },
      'project-detail-site-address-edit',
      'project-detail-dates-edit',
      'worker-editor-add',
      'worker-chip-remove-u-anna',
      'project-detail-upload-cta',
      'detail-camera-capture',
      'attachment-tab-papierkorb',
      'project-detail-activity-feed',
    ],
    editable: [
      'project-title-edit',
      'project-value-edit',
      'project-notes-input',
      'project-message-input',
    ],
  },
  {
    view: 'a project page',
    role: 'worker',
    path: '/projects/geplant',
    shown: ['project-detail-upload-cta', 'detail-camera-capture'],
    editable: ['project-message-input'],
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
    view: 'a project page with invoices',
    role: 'bookkeeper',
    path: '/projects/faellig',
    shown: [{ link: 'Kundendaten öffnen' }, 'invoice-row-issued', 'invoice-download-pdf'],
    editable: ['project-message-input'],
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
  if ('button' in control) {
    return screen.findAllByRole('button', { name: control.button }).then(([first]) => first!);
  }
  if ('link' in control) return screen.findByRole('link', { name: control.link });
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
