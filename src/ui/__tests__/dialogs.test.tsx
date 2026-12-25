/**
 * What the dialogs and the project side panel share: closing (AC-856), a click
 * outside (AC-858), and the message of a failed save (AC-755).
 *
 * <App /> with the real stores and API client; only `fetch` is stubbed. A new
 * dialog needs its line here. Elsewhere: only the topmost closes
 * (`useEscapeKey.test.tsx`), the open photo and PDF (`attachmentLists.test.tsx`),
 * the second step of the e-mail intake (`EmailExtractModal.test.tsx`),
 * the lock while saving (AC-757, each dialog's own test).
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Role } from '@/config/permissions';
import { RESTORE_CONFIRMATION_PHRASE } from '@/config/dataExchangeConfig';
import { STRINGS } from '@/config/strings';
import { useConfirmStore } from '@/state/confirmStore';
import { useUIStore } from '@/state/uiStore';
import { CUSTOMER, openAs, stubServer } from '@/test/stubbedApp';

const click = async (testId: string) => userEvent.click((await screen.findAllByTestId(testId))[0]!);
const clickCell = async (name: string) =>
  userEvent.click(await screen.findByRole('cell', { name }));
const type = async (testId: string, text: string) =>
  userEvent.type(screen.getByTestId(testId), text);

interface Dialog {
  dialog: string;
  role: Role;
  path: string;
  open: () => Promise<void>;
  /** The test ID of an element inside: the text field to type into, if it has one. */
  inside: string;
  takesText?: boolean;
  /** Changes a value of a dialog without a text field. */
  change?: () => Promise<void>;
  /** The test ID of an element of the dialog beneath, which stays open. */
  beneath?: string;
  /** Fills in what a save needs and saves. */
  save?: () => Promise<void>;
}

const openUser = () => clickCell('Name aktiv');
const typePasswords = async (...testIds: string[]) => {
  for (const testId of testIds) await type(testId, 'Lange Passphrase 1');
};

const DIALOGS: Dialog[] = [
  {
    dialog: 'user create form',
    role: 'owner',
    path: '/users',
    open: () => click('user-create-button'),
    inside: 'user-username-input',
    takesText: true,
    save: async () => {
      await type('user-username-input', 'neu');
      await type('user-displayname-input', 'Neu');
      await typePasswords('user-password-input', 'user-password-confirm-input');
      await click('user-role-worker');
      await click('user-submit');
    },
  },
  {
    dialog: 'user panel',
    role: 'owner',
    path: '/users',
    open: openUser,
    inside: 'user-deactivate-button',
  },
  {
    dialog: 'password reset',
    role: 'owner',
    path: '/users',
    open: async () => {
      await openUser();
      await click('user-reset-pw-button');
    },
    inside: 'user-reset-pw-input',
    takesText: true,
    beneath: 'user-delete-button',
  },
  {
    dialog: 'confirmation',
    role: 'owner',
    path: '/users',
    open: async () => {
      await openUser();
      await click('user-deactivate-button');
    },
    inside: 'confirm-cancel',
    beneath: 'user-delete-button',
  },
  {
    dialog: 'project create form',
    role: 'office',
    path: '/projects',
    open: () => click('project-create-button'),
    inside: 'project-title-input',
    takesText: true,
    save: async () => {
      await type('project-number-input', 'P-neu');
      await type('project-title-input', 'Neu');
      await userEvent.click(screen.getByLabelText(`${STRINGS.ui.customer} *`));
      await userEvent.click(
        within(screen.getByTestId('project-customer-options')).getByText(CUSTOMER.name),
      );
      await click('project-submit');
    },
  },
  {
    dialog: 'customer create form',
    role: 'office',
    path: '/customers',
    open: () => click('customer-create-button'),
    inside: 'customer-name-input',
    takesText: true,
    save: async () => {
      await type('customer-name-input', 'Neu');
      await click('customer-submit');
    },
  },
  {
    dialog: 'customer edit form',
    role: 'office',
    path: '/customers',
    open: () => clickCell(CUSTOMER.name),
    inside: 'customer-name-input',
    takesText: true,
    save: async () => {
      await type('customer-name-input', ' neu');
      await click('customer-save');
    },
  },
  {
    dialog: 'notification rule form',
    role: 'owner',
    path: '/benachrichtigungen',
    open: () => click('notification-rule-edit-button'),
    inside: 'notification-rule-event-select',
    change: () => click('notification-rule-enabled-toggle'),
    save: () => click('notification-rule-submit'),
  },
  {
    dialog: 'site address form',
    role: 'office',
    path: '/projects/geplant',
    open: async () => {
      await click('project-detail-site-address-edit');
      await userEvent.click(screen.getByLabelText(STRINGS.projects.siteAddressIdenticalToggle));
    },
    inside: 'project-site-street-input',
    takesText: true,
  },
  {
    dialog: 'password change',
    role: 'worker',
    path: '/meine-projekte',
    open: async () => {
      await click('user-menu-trigger');
      await userEvent.click(screen.getByText(STRINGS.password.change));
    },
    inside: 'pw-change-current',
    takesText: true,
    save: async () => {
      await typePasswords('pw-change-current', 'pw-change-new', 'pw-change-confirm');
      await click('pw-change-submit');
    },
  },
  {
    dialog: 'e-mail intake',
    role: 'office',
    path: '/kanban',
    open: () => click('extract-button'),
    inside: 'extract-email-input',
    takesText: true,
    save: async () => {
      await type('extract-email-input', 'Hallo');
      await click('extract-submit');
    },
  },
  {
    dialog: 'invoice draft form',
    role: 'office',
    path: '/projects/faellig',
    open: () => click('invoice-draft-create'),
    inside: 'invoice-recipient-name-input',
    takesText: true,
  },
  {
    dialog: 'Storno',
    role: 'office',
    path: '/rechnungen/issued',
    open: () => click('invoice-detail-cancel-button'),
    inside: 'invoice-cancel-reason-input',
    takesText: true,
    save: async () => {
      await type('invoice-cancel-reason-input', 'Fehler');
      await click('invoice-cancel-confirm');
    },
  },
  {
    dialog: 'Storno on the project page',
    role: 'office',
    path: '/projects/faellig',
    open: () => click('invoice-cancel-button'),
    inside: 'invoice-cancel-reason-input',
    takesText: true,
    save: async () => {
      await type('invoice-cancel-reason-input', 'Fehler');
      await click('invoice-cancel-confirm');
    },
  },
  {
    dialog: 'export',
    role: 'office',
    path: '/daten',
    open: () => click('data-export-button'),
    inside: 'export-job-start',
    save: () => click('export-job-start'),
  },
  {
    dialog: 'import',
    role: 'owner',
    path: '/daten',
    open: async () =>
      userEvent.upload(
        await screen.findByTestId('data-import-file-input'),
        new File(['zip'], 'export.zip', { type: 'application/zip' }),
      ),
    inside: 'import-job-phrase-input',
    takesText: true,
    save: async () => {
      await type('import-job-phrase-input', RESTORE_CONFIRMATION_PHRASE);
      await click('import-job-start');
    },
  },
  {
    dialog: 'project side panel',
    role: 'office',
    path: '/kanban',
    open: async () => userEvent.click(await screen.findByText('Projekt geplant')),
    inside: 'detail-close',
  },
];

afterEach(() => {
  useUIStore.setState({ selectedProjectId: null });
  if (useConfirmStore.getState().isOpen) useConfirmStore.getState().resolve(false);
  vi.unstubAllGlobals();
});

async function show({ role, path, open, inside }: Dialog): Promise<HTMLElement> {
  openAs(role, path);
  await open();
  return screen.findByTestId(inside);
}

async function enter({ takesText, change }: Dialog, inside: HTMLElement): Promise<void> {
  if (takesText) await userEvent.type(inside, 'x');
  await change?.();
}

/** The dialog's own box: the ancestor that holds the close or cancel button. */
function closeButton(element: HTMLElement): HTMLElement {
  for (let box = element.parentElement; box; box = box.parentElement) {
    const [button] = within(box).queryAllByRole('button', {
      name: new RegExp(`^(${STRINGS.ui.cancel}|${STRINGS.ui.close})$`),
    });
    if (button) return button;
  }
  throw new Error('no close or cancel button');
}

describe.each([
  { how: 'Escape', close: async () => userEvent.keyboard('{Escape}') },
  { how: 'its button', close: async (el: HTMLElement) => userEvent.click(closeButton(el)) },
])('AC-856: $how closes a dialog and stores nothing', ({ close }) => {
  it.each(DIALOGS)('$dialog', async (row) => {
    const changes = stubServer();
    const inside = await show(row);
    await enter(row, inside);

    await close(inside);

    await waitFor(() => expect(inside).not.toBeInTheDocument());
    if (row.beneath) expect(screen.getByTestId(row.beneath)).toBeInTheDocument();
    expect(changes).toEqual([]);
  });
});

// The close button saves such a field, because the user leaves it.
describe('AC-856: Escape stores nothing typed into a field that saves when left', () => {
  it.each([
    { dialog: 'user panel', field: 'user-panel-displayname-input', value: 'Tippfehler' },
    { dialog: 'project side panel', field: 'detail-date-start', value: '2026-05-05' },
  ])('$dialog', async ({ dialog, field, value }) => {
    const changes = stubServer();
    await show(DIALOGS.find((row) => row.dialog === dialog)!);
    const input = screen.getByTestId(field);
    input.focus();
    fireEvent.change(input, { target: { value } });

    await userEvent.keyboard('{Escape}');

    await waitFor(() => expect(input).not.toBeInTheDocument());
    expect(changes).toEqual([]);
  });
});

describe('AC-858: a click outside a dialog that takes input keeps it open with its input', () => {
  it.each(DIALOGS.filter((d) => d.takesText || d.change))('$dialog', async (row) => {
    stubServer();
    const inside = await show(row);
    const form = inside.closest('form, [role="dialog"]')!;
    const values = () =>
      [...form.querySelectorAll<HTMLInputElement>('input, select, textarea')].map((field) =>
        field.type === 'checkbox' ? field.checked : field.value,
      );
    const untouched = values();
    await enter(row, inside);
    const entered = values();
    expect(entered).not.toEqual(untouched);

    // Some forms have a panel between them and the overlay: click each.
    for (let el = form.parentElement; el && el !== document.body; el = el.parentElement) {
      fireEvent.mouseDown(el);
      fireEvent.mouseUp(el);
      fireEvent.click(el);
    }

    expect(inside).toBeInTheDocument();
    expect(values()).toEqual(entered);
  });
});

describe('AC-755: a failed save shows the message in the dialog', () => {
  it.each(DIALOGS.filter((d) => d.save))('$dialog', async (row) => {
    const message = 'Speichern ging schief.';
    const changes = stubServer({
      write: () => new Response(JSON.stringify({ code: 'SERVER_ERROR', message }), { status: 500 }),
    });
    const inside = await show(row);

    await row.save!();

    await waitFor(() => expect(changes).toHaveLength(1));
    const box = inside.closest<HTMLElement>('form, [role="dialog"]')!;
    expect(await within(box).findByText(message)).toBeInTheDocument();
  });
});
