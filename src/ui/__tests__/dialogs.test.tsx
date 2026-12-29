/**
 * What the dialogs and the project side panel share: closing (AC-856), the
 * question before unsaved input is dropped (AC-877), a click outside (AC-858),
 * and the message of a failed save (AC-755).
 *
 * <App /> with the real stores and API client; only `fetch` is stubbed. A new
 * dialog needs its line here. Elsewhere: only the topmost closes
 * (`useEscapeKey.test.tsx`), the suggestion lists (each form's own test), the
 * open photo and PDF (`attachmentLists.test.tsx`), the second step of the
 * e-mail intake (`EmailExtractModal.test.tsx`),
 * the lock while saving (AC-757, each dialog's own test), unsaved input
 * outside a dialog (`unsavedInput.test.tsx`).
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Role } from '@/config/permissions';
import { STRINGS } from '@/config/strings';
import { useConfirmStore } from '@/state/confirmStore';
import { useProjectStore } from '@/state/projectStore';
import { useUIStore } from '@/state/uiStore';
import { deferred } from '@/test/dialogInFlight';
import {
  ADDRESS,
  CUSTOMER,
  NEXT_NUMBER,
  openAs,
  OTHER_CUSTOMER,
  PROJECTS,
  reloadAsks,
  stubServer,
  USERS,
} from '@/test/stubbedApp';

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

const customerField = () =>
  within(screen.getByTestId('project-customer-select')).getByRole('combobox');
const pickCustomer = async (name: string) => {
  await userEvent.click(customerField());
  await userEvent.click(await screen.findByRole('option', { name: new RegExp(name) }));
};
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
    open: async () => {
      await click('project-create-button');
      // The filled-in number is no input of the user's.
      await screen.findByDisplayValue(NEXT_NUMBER);
    },
    inside: 'project-title-input',
    fill: async () => {
      await type('project-number-input', '-neu');
      await type('project-title-input', 'Neu');
      await pickCustomer(CUSTOMER.name);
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
      // Nor may it open again, once the name gets the focus back.
      await userEvent.tab();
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
    dialog: 'customer change form',
    role: 'office',
    path: '/projects/geplant',
    open: () => click('project-detail-customer-edit'),
    inside: 'project-customer-save',
    fill: () => pickCustomer(OTHER_CUSTOMER.name),
    submit: () => click('project-customer-save'),
  },
  {
    dialog: 'site address form',
    role: 'office',
    path: '/projects/geplant',
    open: () => click('project-detail-site-address-edit'),
    inside: 'project-site-street-input',
    fill: async () => {
      await userEvent.click(screen.getByLabelText(STRINGS.projects.siteAddressIdenticalToggle));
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
  useProjectStore.setState(useProjectStore.getInitialState(), true);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** The dialog without its overlay. The password reset lies in the user panel's. */
const boxOf = (inside: HTMLElement) =>
  inside.closest<HTMLElement>('[role="dialog"]') ??
  inside.closest<HTMLElement>('fieldset:not(fieldset fieldset)')!;

/** What the user entered in the dialog. */
const valuesOf = (box: HTMLElement) =>
  [...box.querySelectorAll<HTMLInputElement>('input, select, textarea')].map((field) =>
    field.type === 'checkbox' ? field.checked : field.value,
  );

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

const WAYS_TO_CLOSE = [
  { how: 'Escape', close: async () => userEvent.keyboard('{Escape}') },
  { how: 'its button', close: async (el: HTMLElement) => userEvent.click(closeButton(el)) },
];

describe.each(WAYS_TO_CLOSE)(
  'AC-856: $how closes a dialog without unsaved input at once and stores nothing',
  ({ close }) => {
    it.each(DIALOGS)('$dialog', async (row) => {
      const changes = stubServer();
      const inside = await show(row);

      await close(inside);

      await waitFor(() => expect(inside).not.toBeInTheDocument());
      if (row.beneath) expect(screen.getByTestId(row.beneath)).toBeInTheDocument();
      expect(changes).toEqual([]);
    });
  },
);

const ASKING = DIALOGS.filter((row) => row.fill);
const question = () => screen.findByText(STRINGS.ui.discardInputConfirm);
const noQuestion = () =>
  expect(screen.queryByText(STRINGS.ui.discardInputConfirm)).not.toBeInTheDocument();
const keepEditing = () => userEvent.click(screen.getByText(STRINGS.ui.keepEditing));
const discard = () =>
  userEvent.click(within(screen.getByTestId('confirm-dialog')).getByText(STRINGS.ui.discardInput));

describe.each(WAYS_TO_CLOSE)('AC-877: $how asks before it drops unsaved input', ({ close }) => {
  it.each(ASKING)('$dialog', async (row) => {
    const changes = stubServer();
    const inside = await show(row);
    await row.fill!();
    const entered = valuesOf(boxOf(inside));

    await close(inside);
    await question();
    expect(screen.getByRole('button', { name: STRINGS.ui.keepEditing })).toHaveFocus();
    await userEvent.keyboard('{Escape}');

    noQuestion();
    expect(inside).toBeInTheDocument();
    expect(valuesOf(boxOf(inside))).toEqual(entered);

    await close(inside);
    await question();
    await discard();

    await waitFor(() => expect(inside).not.toBeInTheDocument());
    if (row.beneath) expect(screen.getByTestId(row.beneath)).toBeInTheDocument();
    expect(changes).toEqual([]);
  });
});

describe('AC-877: going back in the browser asks before it drops unsaved input', () => {
  it.each(ASKING)('$dialog', async (row) => {
    stubServer();
    const before = row.role === 'worker' ? '/projects/geplant' : '/calendar';
    const router = openAs(row.role, row.path, [before]);
    const path = () => router.state.location.pathname;
    await row.open();
    const inside = await screen.findByTestId(row.inside);
    await row.fill!();
    const entered = valuesOf(boxOf(inside));

    act(() => void router.navigate(-1));
    await question();
    await keepEditing();

    expect(path()).toBe(row.path);
    expect(inside).toBeInTheDocument();
    expect(valuesOf(boxOf(inside))).toEqual(entered);

    act(() => void router.navigate(-1));
    await question();
    await discard();

    await waitFor(() => expect(path()).toBe(before));
    await waitFor(() => expect(inside).not.toBeInTheDocument());
    noQuestion();
  });
});

describe('AC-877: every field counts, until it is put back to its original value', () => {
  // Searches for a person or customer to pick; what is picked counts, see below.
  const SEARCH = 'notification-rule-user-search';
  const isSearch = (field: HTMLElement) =>
    field.dataset.testid === SEARCH || field.role === 'combobox';
  const ONLY_SEARCH = ['customer change form'];

  it.each(ASKING.filter((row) => !ONLY_SEARCH.includes(row.dialog)))('$dialog', async (row) => {
    stubServer();
    const inside = await show(row);
    const fields = [
      ...(inside.closest('form') ?? boxOf(inside)).querySelectorAll<HTMLInputElement>(
        'input:enabled:not([readonly]), select, textarea',
      ),
    ].filter((field) => !isSearch(field));
    expect(fields).not.toEqual([]);

    for (const field of fields) {
      const { value } = field;
      const other =
        field instanceof HTMLSelectElement
          ? [...(field as HTMLSelectElement).options].find((o) => o.value !== value)!.value
          : field.type === 'date'
            ? '2026-06-01'
            : `${value}7`;
      const set = (next: string) =>
        field.type === 'checkbox'
          ? fireEvent.click(field)
          : fireEvent.change(field, { target: { value: next } });

      set(other);
      expect(reloadAsks()).toBe(true);
      set(value);
      expect(reloadAsks()).toBe(false);
    }

    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(inside).not.toBeInTheDocument());
  });

  it('project create form, customer', async () => {
    stubServer();
    await show(DIALOGS.find((row) => row.dialog === 'project create form')!);

    await userEvent.type(customerField(), 'getippt');
    expect(reloadAsks()).toBe(false);
    await userEvent.tab();
    await pickCustomer(CUSTOMER.name);
    expect(reloadAsks()).toBe(true);
  });

  it('customer change form, customer', async () => {
    stubServer();
    await show(DIALOGS.find((row) => row.dialog === 'customer change form')!);

    await userEvent.type(customerField(), 'getippt');
    expect(reloadAsks()).toBe(false);
    await userEvent.tab();
    await pickCustomer(OTHER_CUSTOMER.name);
    expect(reloadAsks()).toBe(true);
    await pickCustomer(CUSTOMER.name);
    expect(reloadAsks()).toBe(false);
  });

  it('project create form, site address', async () => {
    stubServer();
    await show(DIALOGS.find((row) => row.dialog === 'project create form')!);

    await userEvent.click(screen.getByLabelText(STRINGS.projects.siteAddressIdenticalToggle));
    expect(reloadAsks()).toBe(true);
    await userEvent.click(screen.getByLabelText(STRINGS.projects.siteAddressIdenticalToggle));
    expect(reloadAsks()).toBe(false);
  });

  it('site address form, stored address', async () => {
    const project = { ...PROJECTS[0]!, siteAddress: ADDRESS };
    stubServer({
      answers: {
        '/api/projects': { data: [project], total: 1 },
        [`/api/projects/${project.id}`]: project,
      },
    });
    await show(DIALOGS.find((row) => row.dialog === 'site address form')!);

    for (const part of ['street', 'zip', 'city'] as const) {
      const input = screen.getByTestId(`project-site-${part}-input`);
      fireEvent.change(input, { target: { value: 'anders' } });
      expect(reloadAsks()).toBe(true);
      fireEvent.change(input, { target: { value: ADDRESS[part] } });
      expect(reloadAsks()).toBe(false);
    }
  });

  it('notification rule form, person', async () => {
    stubServer();
    await show(DIALOGS.find((row) => row.dialog === 'notification rule form')!);

    await type(SEARCH, 'aktiv');
    expect(reloadAsks()).toBe(false);
    await click('notification-rule-user-suggestion-aktiv');
    expect(reloadAsks()).toBe(true);
    await click('notification-rule-user-chip-remove-aktiv');
    expect(reloadAsks()).toBe(false);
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
describe('AC-877: Escape asks before it drops the text of a field that saves when left', () => {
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
    await question();
    await keepEditing();
    expect(input).toHaveValue(value);
    expect(input).toHaveFocus();
    expect(changes).toEqual([]);

    await userEvent.keyboard('{Escape}');
    await question();
    await discard();

    await waitFor(() => expect(input).not.toBeInTheDocument());
    expect(changes).toEqual([]);
  });
});

describe('AC-856: the close button of the user panel', () => {
  const openPanel = async () => {
    const changes = stubServer({ write: () => new Response(JSON.stringify(USERS[0])) });
    openAs('owner', '/users');
    await openUser();
    return changes;
  };
  const close = () => userEvent.click(screen.getByRole('button', { name: STRINGS.ui.close }));

  it('saves a typed field, because the user leaves it', async () => {
    const changes = await openPanel();
    await type('user-panel-displayname-input', ' neu');

    await close();

    await waitFor(() =>
      expect(screen.queryByTestId('user-panel-displayname-input')).not.toBeInTheDocument(),
    );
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
    const untouched = valuesOf(form);
    await row.fill!();
    const entered = valuesOf(form);
    expect(entered).not.toEqual(untouched);

    // Some forms have a panel between them and the overlay: click each.
    for (let el = form.parentElement; el && el !== document.body; el = el.parentElement) {
      await userEvent.click(el);
    }

    expect(inside).toBeInTheDocument();
    expect(valuesOf(form)).toEqual(entered);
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

// The e-mail intake saves in its second step (`unsavedInput.test.tsx`).
describe('AC-755: a save that fails after its dialog was left shows the message in the banner (#1529)', () => {
  it.each(ASKING.filter((row) => row.dialog !== 'e-mail intake'))('$dialog', async (row) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const message = 'Speichern ging schief.';
    const answer = deferred<Response>();
    const changes = stubServer({ write: () => answer.promise });
    const before = row.role === 'worker' ? '/projects/geplant' : '/calendar';
    const router = openAs(row.role, row.path, [before]);
    await row.open();
    const inside = await screen.findByTestId(row.inside);
    await row.fill!();
    await row.submit!();
    await waitFor(() => expect(changes).toHaveLength(1));

    act(() => void router.navigate(-1));
    await act(async () => void (await vi.advanceTimersByTimeAsync(10_000)));
    await userEvent.click(await screen.findByRole('button', { name: 'Verlassen' }));
    await waitFor(() => expect(inside).not.toBeInTheDocument());
    expect(screen.queryByTestId('mutation-error-banner')).not.toBeInTheDocument();
    await act(async () =>
      answer.resolve(
        new Response(JSON.stringify({ code: 'SERVER_ERROR', message }), { status: 500 }),
      ),
    );

    expect(await screen.findByTestId('mutation-error-banner')).toHaveTextContent(message);
    // `getByText` also fails on a second one.
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(router.state.location.pathname).toBe(before);
  });
});
