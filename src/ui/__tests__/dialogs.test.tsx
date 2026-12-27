/**
 * What the dialogs and the project side panel share: closing (AC-856), a click
 * outside (AC-858), and the message of a failed save (AC-755).
 *
 * <App /> with the real stores and API client; only `fetch` is stubbed. A new
 * dialog needs its line here. Elsewhere: only the topmost closes
 * (`useEscapeKey.test.tsx`), the suggestion lists (each form's own test), the
 * open photo and PDF (`attachmentLists.test.tsx`), the second step of the
 * e-mail intake (`EmailExtractModal.test.tsx`),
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
  /** The test ID of an element inside. */
  inside: string;
  /** Enters what a save needs, if the dialog takes input. */
  fill?: () => Promise<void>;
  submit?: () => Promise<void>;
  /** The test ID of an element of the dialog beneath, which stays open. */
  beneath?: string;
}

const openUser = () => clickCell('Name aktiv');
const typePasswords = async (...testIds: string[]) => {
  for (const testId of testIds) await type(testId, 'Lange Passphrase 1');
};

const DATES_FORM = {
  inside: 'project-dates-end-input',
  fill: async () => {
    fireEvent.change(screen.getByTestId('project-dates-end-input'), {
      target: { value: '2026-05-09' },
    });
  },
  submit: () => click('project-dates-save'),
};

const DIALOGS: Dialog[] = [
  {
    dialog: 'user create form',
    role: 'owner',
    path: '/users',
    open: () => click('user-create-button'),
    inside: 'user-username-input',
    fill: async () => {
      await type('user-username-input', 'neu');
      await type('user-displayname-input', 'Neu');
      await typePasswords('user-password-input', 'user-password-confirm-input');
      await click('user-role-worker');
    },
    submit: () => click('user-submit'),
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
    fill: () => typePasswords('user-reset-pw-input', 'user-reset-pw-confirm'),
    submit: () => click('user-reset-pw-submit'),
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
    fill: async () => {
      await type('project-number-input', 'P-neu');
      await type('project-title-input', 'Neu');
      await userEvent.click(screen.getByLabelText(`${STRINGS.ui.customer} *`));
      await userEvent.click(
        within(screen.getByTestId('project-customer-options')).getByText(CUSTOMER.name),
      );
    },
    submit: () => click('project-submit'),
  },
  {
    dialog: 'customer create form',
    role: 'office',
    path: '/customers',
    open: () => click('customer-create-button'),
    inside: 'customer-name-input',
    fill: async () => {
      await type('customer-name-input', 'Neu');
      // The match list opens a moment later and would take the next Escape.
      await screen.findByTestId('customer-match-dropdown');
      await userEvent.keyboard('{Escape}');
    },
    submit: () => click('customer-submit'),
  },
  {
    dialog: 'customer edit form',
    role: 'office',
    path: '/customers',
    open: () => clickCell(CUSTOMER.name),
    inside: 'customer-name-input',
    fill: async () => {
      await type('customer-name-input', ' neu');
    },
    submit: () => click('customer-save'),
  },
  {
    dialog: 'notification rule form',
    role: 'owner',
    path: '/benachrichtigungen',
    open: () => click('notification-rule-edit-button'),
    inside: 'notification-rule-event-select',
    fill: () => click('notification-rule-enabled-toggle'),
    submit: () => click('notification-rule-submit'),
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
    fill: async () => {
      await type('project-site-street-input', 'Neuer Weg 1');
      await type('project-site-zip-input', '50667');
      await type('project-site-city-input', 'Köln');
    },
    submit: () => click('project-site-save'),
  },
  {
    dialog: 'project dates form',
    role: 'office',
    path: '/projects/geplant',
    open: () => click('project-detail-dates-edit'),
    ...DATES_FORM,
  },
  {
    dialog: 'project dates form over the side panel',
    role: 'office',
    path: '/kanban',
    open: async () => {
      await userEvent.click(await screen.findByText('Projekt geplant'));
      await click('detail-dates-edit');
    },
    ...DATES_FORM,
    beneath: 'detail-close',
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
    fill: async () => {
      await typePasswords('pw-change-current', 'pw-change-new', 'pw-change-confirm');
    },
    submit: () => click('pw-change-submit'),
  },
  {
    dialog: 'e-mail intake',
    role: 'office',
    path: '/kanban',
    open: () => click('extract-button'),
    inside: 'extract-email-input',
    fill: async () => {
      await type('extract-email-input', 'Hallo');
    },
    submit: () => click('extract-submit'),
  },
  {
    dialog: 'invoice draft form',
    role: 'office',
    path: '/projects/faellig',
    open: () => click('invoice-draft-create'),
    inside: 'invoice-recipient-name-input',
    fill: async () => {
      await type('invoice-recipient-name-input', ' neu');
      await type('invoice-line-description-input', 'Streichen');
      await type('invoice-line-unit-price-input', '10');
    },
    submit: () => click('invoice-form-save'),
  },
  {
    dialog: 'Storno',
    role: 'office',
    path: '/rechnungen/issued',
    open: () => click('invoice-detail-cancel-button'),
    inside: 'invoice-cancel-reason-input',
    fill: async () => {
      await type('invoice-cancel-reason-input', 'Fehler');
    },
    submit: () => click('invoice-cancel-confirm'),
  },
  {
    dialog: 'Storno on the project page',
    role: 'office',
    path: '/projects/faellig',
    open: () => click('invoice-cancel-button'),
    inside: 'invoice-cancel-reason-input',
    fill: async () => {
      await type('invoice-cancel-reason-input', 'Fehler');
    },
    submit: () => click('invoice-cancel-confirm'),
  },
  {
    dialog: 'export',
    role: 'office',
    path: '/daten',
    open: () => click('data-export-button'),
    inside: 'export-job-start',
    submit: () => click('export-job-start'),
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
    fill: async () => {
      await type('import-job-phrase-input', RESTORE_CONFIRMATION_PHRASE);
    },
    submit: () => click('import-job-start'),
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

/** The dialog without its overlay. The password reset lies in the user panel's. */
const boxOf = (inside: HTMLElement) =>
  inside.closest<HTMLElement>('[role="dialog"]') ??
  inside.closest<HTMLElement>('fieldset:not(fieldset fieldset)')!;

async function show({ role, path, open, inside }: Dialog): Promise<HTMLElement> {
  openAs(role, path);
  await open();
  return screen.findByTestId(inside);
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
    await row.fill?.();

    await close(inside);

    await waitFor(() => expect(inside).not.toBeInTheDocument());
    if (row.beneath) expect(screen.getByTestId(row.beneath)).toBeInTheDocument();
    expect(changes).toEqual([]);
  });
});

it('AC-856: Escape closes the worker filter', async () => {
  stubServer();
  openAs('office', '/projects');
  await click('worker-filter-toggle');
  expect(screen.getByTestId('worker-filter-popover')).toBeInTheDocument();

  await userEvent.keyboard('{Escape}');

  expect(screen.queryByTestId('worker-filter-popover')).not.toBeInTheDocument();
});

// The close button saves such a field, because the user leaves it.
describe('AC-856: Escape stores nothing typed into a field that saves when left', () => {
  it.each([
    { dialog: 'user panel', field: 'user-panel-displayname-input', value: 'Tippfehler' },
    { dialog: 'user panel', field: 'user-email-input', value: 'neu@firma.de' },
  ])('$dialog, $field', async ({ dialog, field, value }) => {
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

describe('AC-856: the close button of the user panel', () => {
  const openPanel = async () => {
    const changes = stubServer();
    openAs('owner', '/users');
    await openUser();
    return changes;
  };
  const close = () => userEvent.click(screen.getByRole('button', { name: STRINGS.ui.close }));

  it('saves a typed field, because the user leaves it', async () => {
    const changes = await openPanel();
    await type('user-panel-displayname-input', ' neu');

    await close();

    expect(screen.queryByTestId('user-panel-displayname-input')).not.toBeInTheDocument();
    expect(changes).toEqual(['PATCH /api/users/aktiv']);
  });

  it('closes the password reset on top of it too', async () => {
    const changes = await openPanel();
    await click('user-reset-pw-button');

    await close();

    expect(screen.queryByTestId('user-delete-button')).not.toBeInTheDocument();
    expect(changes).toEqual([]);
  });
});

// Its close button saves the field, so the table opens it without input.
const USER_PANEL_WITH_INPUT: Dialog = {
  ...DIALOGS.find((d) => d.dialog === 'user panel')!,
  fill: () => type('user-panel-displayname-input', ' neu'),
};

describe('AC-858: a click outside a dialog that takes input keeps it open with its input', () => {
  it.each([...DIALOGS.filter((d) => d.fill), USER_PANEL_WITH_INPUT])('$dialog', async (row) => {
    stubServer();
    const inside = await show(row);
    const form = boxOf(inside);
    const values = () =>
      [...form.querySelectorAll<HTMLInputElement>('input, select, textarea')].map((field) =>
        field.type === 'checkbox' ? field.checked : field.value,
      );
    const untouched = values();
    await row.fill!();
    const entered = values();
    expect(entered).not.toEqual(untouched);

    // Some forms have a panel between them and the overlay: click each.
    for (let el = form.parentElement; el && el !== document.body; el = el.parentElement) {
      await userEvent.click(el);
    }

    expect(inside).toBeInTheDocument();
    expect(values()).toEqual(entered);
  });
});

describe('AC-755: a failed save shows the message in the dialog', () => {
  it.each(DIALOGS.filter((d) => d.submit))('$dialog', async (row) => {
    const message = 'Speichern ging schief.';
    const changes = stubServer({
      write: () => new Response(JSON.stringify({ code: 'SERVER_ERROR', message }), { status: 500 }),
    });
    const inside = await show(row);

    await row.fill?.();
    await row.submit!();

    await waitFor(() => expect(changes).toHaveLength(1));
    expect(await within(boxOf(inside)).findByText(message)).toBeInTheDocument();
  });
});
