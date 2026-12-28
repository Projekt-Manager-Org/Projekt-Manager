/**
 * The customer view: list, create form, edit form and delete.
 *
 * The API client is replaced by a small server that keeps its customers in
 * `stored`; the real stores run. What the server itself does with a request
 * is tested in src/server/__tests__/customers.test.ts.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import type { ApiResult } from '@/api/client';
import type { Customer } from '@/domain/types';
import { STRINGS } from '@/config/strings';
import { deferred, expectDialogLocked } from '@/test/dialogInFlight';

type CustomerCreateResult = ApiResult<Customer>;
type CustomerListResult = ApiResult<{ customers: Customer[]; total: number }>;
type ListParams = { search?: string; sortBy?: string; sortDir?: string };

const customerCreateMock = vi.fn<(body?: unknown) => Promise<CustomerCreateResult>>();
const customerListMock = vi.fn<(params?: ListParams) => Promise<CustomerListResult>>();
const customerGetMock = vi.fn<(id?: string) => Promise<ApiResult<Customer>>>();
const customerDeleteMock = vi.fn<(id?: string) => Promise<ApiResult<null>>>();

vi.mock('@/api/client', () => ({
  customerApi: {
    list: (...args: unknown[]) =>
      customerListMock(...(args as Parameters<typeof customerListMock>)),
    create: (...args: unknown[]) =>
      customerCreateMock(...(args as Parameters<typeof customerCreateMock>)),
    get: (...args: unknown[]) => customerGetMock(...(args as Parameters<typeof customerGetMock>)),
    update: vi.fn(),
    delete: (...args: unknown[]) =>
      customerDeleteMock(...(args as Parameters<typeof customerDeleteMock>)),
  },
  projectApi: {
    list: vi.fn(),
    create: vi.fn(),
    delete: vi.fn(),
    update: vi.fn(),
    updateDates: vi.fn(),
    transitionForward: vi.fn(),
    transitionBackward: vi.fn(),
  },
  authApi: {
    me: vi.fn().mockResolvedValue({ ok: false }),
    login: vi.fn(),
    logout: vi.fn(),
  },
  userApi: { list: vi.fn() },
  storageUsageApi: { getGlobal: vi.fn(async () => failed('')) },
}));

const { CustomerManagement } = await import('@/ui/management/CustomerManagement');
const { useAuthStore } = await import('@/state/authStore');
const { useCustomerStore } = await import('@/state/customerStore');
const { useConfirmStore } = await import('@/state/confirmStore');
const { customerApi } = await import('@/api/client');

function emptyList(): CustomerListResult {
  return { ok: true, data: { customers: [], total: 0 } };
}

function networkError(): ApiResult<never> {
  return {
    ok: false,
    error: { code: 'NETWORK_ERROR', message: 'Netzwerkfehler' },
    category: 'network',
    sessionExpired: false,
  };
}

function ok<T>(data: T): ApiResult<T> {
  return { ok: true, data };
}

function failed(message: string): ApiResult<never> {
  return {
    ok: false,
    error: { code: 'SERVER_ERROR', message },
    category: 'server_error',
    sessionExpired: false,
  };
}

/** No value occurs twice, so none can stand in for another. */
const ADA: Customer = {
  id: 'c-1',
  name: 'Ada',
  phone: '0221-1111',
  email: 'ada@example.de',
  address: { street: 'Hauptstr. 1', zip: '50667', city: 'Köln' },
  ustId: 'DE123456789',
  notes: 'Kontakt über Empfehlung',
  version: 3,
  createdAt: '2026-03-30T00:00:00Z',
  updatedAt: '2026-03-30T00:00:00Z',
  createdBy: null,
  updatedBy: null,
};
const BERTA: Customer = {
  ...ADA,
  id: 'c-2',
  name: 'Berta',
  phone: '0221-2222',
  email: 'berta@example.de',
};

let stored: Customer[];

beforeEach(() => {
  stored = [ADA, BERTA];
  customerListMock.mockReset().mockImplementation(async (params) => {
    const customers = stored.filter((c) =>
      c.name.toLowerCase().includes(params?.search?.toLowerCase() ?? ''),
    );
    return ok({ customers, total: customers.length });
  });
  customerCreateMock.mockReset().mockImplementation(async (body) => {
    const created = { ...ADA, ...(body as Partial<Customer>), version: 1 };
    stored = [...stored, created];
    return ok(created);
  });
  vi.mocked(customerApi.update)
    .mockReset()
    .mockImplementation(async (id, version, body) => {
      stored = stored.map((c) =>
        c.id === id ? ({ ...c, ...body, version: version + 1 } as Customer) : c,
      );
      return ok(stored.find((c) => c.id === id)!);
    });
  customerDeleteMock.mockReset().mockImplementation(async (id) => {
    stored = stored.filter((c) => c.id !== id);
    return ok(null);
  });
  customerGetMock.mockReset();
  useAuthStore.setState({
    authUser: {
      id: 'u-1',
      username: 'owner',
      displayName: 'Owner',
      roles: ['owner'],
      email: null,
      themePreference: 'system',
      pushMuted: false,
    },
    authError: null,
    sessionChecked: true,
  });
  useCustomerStore.setState({
    customers: [],
    total: 0,
    loading: false,
    error: null,
    search: '',
    sortBy: 'name',
    sortDir: 'asc',
  });
});

/** The text of every list row, cell by cell. */
const rows = () =>
  within(screen.getByTestId('customer-table'))
    .getAllByRole('row')
    .slice(1)
    .map((row) =>
      within(row)
        .getAllByRole('cell')
        .slice(0, 4)
        .map((cell) => cell.textContent),
    );

async function openCreate(): Promise<void> {
  render(<CustomerManagement />, { wrapper: MemoryRouter });
  await userEvent.click(screen.getByTestId('customer-create-button'));
}

async function openEdit(name: string): Promise<void> {
  render(<CustomerManagement />, { wrapper: MemoryRouter });
  await userEvent.click(await screen.findByText(name));
}

const field = {
  name: () => screen.getByTestId('customer-name-input'),
  phone: () => screen.getByLabelText(STRINGS.ui.phone),
  email: () => screen.getByLabelText(STRINGS.ui.email),
  street: () => screen.getByTestId('customer-street-input'),
  zip: () => screen.getByTestId('customer-zip-input'),
  city: () => screen.getByTestId('customer-city-input'),
  ustId: () => screen.getByTestId('customer-ustid-input'),
  notes: () => screen.getByTestId('customer-notes-input'),
};
type Field = keyof typeof field;

async function enter(values: Partial<Record<Field, string>>): Promise<void> {
  for (const [name, value] of Object.entries(values)) {
    await userEvent.clear(field[name as Field]());
    if (value) await userEvent.type(field[name as Field](), value);
  }
}

const formShows = () =>
  Object.fromEntries(
    (Object.keys(field) as Field[]).map((name) => [
      name,
      (field[name]() as HTMLInputElement).value,
    ]),
  );

describe('AC-867: the create form', () => {
  const ENTERED = {
    name: 'Neu',
    phone: '0170-3333',
    email: 'neu@example.de',
    street: 'Ring 7',
    zip: '51103',
    city: 'Bonn',
    ustId: 'DE999888777',
    notes: 'Hinterhof',
  };

  it('sends every value entered', async () => {
    await openCreate();
    await enter(ENTERED);
    await userEvent.click(screen.getByTestId('customer-submit'));

    await waitFor(() => expect(customerCreateMock).toHaveBeenCalledTimes(1));
    const { street, zip, city, ...rest } = ENTERED;
    expect(customerCreateMock).toHaveBeenCalledWith({
      ...rest,
      address: { street, zip, city },
      id: expect.any(String),
    });
  });

  // An address part of only whitespace counts as empty (data-model.md §5.6).
  it('sends what is not entered as empty', async () => {
    await openCreate();
    await enter({ name: 'Neu', street: '   ' });
    await userEvent.click(screen.getByTestId('customer-submit'));

    await waitFor(() => expect(customerCreateMock).toHaveBeenCalledTimes(1));
    expect(customerCreateMock).toHaveBeenCalledWith({
      id: expect.any(String),
      name: 'Neu',
      phone: null,
      email: null,
      address: null,
      ustId: null,
      notes: null,
    });
  });
});

it('AC-811: a retried create sends the same id, the next form a new one', async () => {
  customerCreateMock.mockResolvedValueOnce(failed('Netzwerkfehler'));
  await openCreate();
  await enter({ name: 'Neu' });
  await userEvent.click(screen.getByTestId('customer-submit'));
  await screen.findByText('Netzwerkfehler');
  await userEvent.click(screen.getByTestId('customer-submit'));
  await waitFor(() => expect(screen.queryByTestId('customer-submit')).not.toBeInTheDocument());

  await userEvent.click(screen.getByTestId('customer-create-button'));
  await enter({ name: 'Anders' });
  await userEvent.click(screen.getByTestId('customer-submit'));

  await waitFor(() => expect(customerCreateMock).toHaveBeenCalledTimes(3));
  const [first, retry, next] = customerCreateMock.mock.calls.map(
    ([body]) => (body as { id: string }).id,
  );
  expect(retry).toBe(first);
  expect(next).not.toBe(first);
});

describe('AC-539: the list after a create', () => {
  async function createNeu(): Promise<void> {
    await userEvent.click(screen.getByTestId('customer-create-button'));
    await enter({ name: 'Neu' });
    await userEvent.click(screen.getByTestId('customer-submit'));
    await waitFor(() => expect(screen.queryByTestId('customer-submit')).not.toBeInTheDocument());
  }
  const names = () => rows().map(([name]) => name);

  it('shows the new customer', async () => {
    render(<CustomerManagement />, { wrapper: MemoryRouter });
    await createNeu();

    expect(names()).toEqual(['Ada', 'Berta', 'Neu']);
  });

  it('keeps to the active search', async () => {
    render(<CustomerManagement />, { wrapper: MemoryRouter });
    await userEvent.type(screen.getByTestId('customer-search'), 'Ada');
    await waitFor(() => expect(names()).toEqual(['Ada']));
    await createNeu();

    expect(names()).toEqual(['Ada']);
  });
});

describe('AC-868: the edit form', () => {
  const { id, version, name, phone, email, address, ustId, notes } = ADA;
  const VALUES = { name, phone, email, address, ustId, notes };

  it('opens with every stored value', async () => {
    await openEdit('Ada');

    expect(formShows()).toEqual({ name, phone, email, ...address, ustId, notes });
  });

  it.each<[string, Partial<Record<Field, string>>, Partial<Customer>]>([
    ['nothing changed', {}, {}],
    ['a new name', { name: 'Ada Neu' }, { name: 'Ada Neu' }],
    ['a new phone', { phone: '0170-3' }, { phone: '0170-3' }],
    ['a new email', { email: 'neu@x.de' }, { email: 'neu@x.de' }],
    [
      'a new address',
      { street: 'Ring 7', zip: '51103', city: 'Bonn' },
      { address: { street: 'Ring 7', zip: '51103', city: 'Bonn' } },
    ],
    ['a new USt-IdNr.', { ustId: 'DE1' }, { ustId: 'DE1' }],
    ['new notes', { notes: 'Zahlt spät' }, { notes: 'Zahlt spät' }],
    ['an emptied phone', { phone: '' }, { phone: null }],
    ['an emptied email', { email: '' }, { email: null }],
    ['an emptied address', { street: '', zip: '', city: '' }, { address: null }],
    ['an emptied USt-IdNr.', { ustId: '' }, { ustId: null }],
    ['emptied notes', { notes: '' }, { notes: null }],
  ])('sends %s and every other value', async (_, entered, change) => {
    await openEdit('Ada');
    await enter(entered);
    await userEvent.click(screen.getByTestId('customer-save'));

    await waitFor(() => expect(customerApi.update).toHaveBeenCalledTimes(1));
    expect(customerApi.update).toHaveBeenCalledWith(id, version, { ...VALUES, ...change });
  });

  it('closes after the save, and the list shows the new values', async () => {
    await openEdit('Ada');
    await enter({ name: 'Ada Neu', phone: '0170-3', city: 'Bonn' });
    await userEvent.click(screen.getByTestId('customer-save'));

    await waitFor(() => expect(screen.queryByTestId('customer-save')).not.toBeInTheDocument());
    expect(rows()[0]).toEqual(['Ada Neu', '0170-3', 'ada@example.de', 'Bonn']);
  });
});

describe('AC-521: a partial address is named and not sent', () => {
  it('in the create form', async () => {
    await openCreate();
    await enter({ name: 'Neu', city: 'Köln' });
    await userEvent.click(screen.getByTestId('customer-submit'));

    expect(await screen.findByText(STRINGS.customers.addressPartial)).toBeInTheDocument();
    expect(customerCreateMock).not.toHaveBeenCalled();
  });

  it('in the edit form', async () => {
    await openEdit('Ada');
    await enter({ zip: '' });
    await userEvent.click(screen.getByTestId('customer-save'));

    expect(await screen.findByText(STRINGS.customers.addressPartial)).toBeInTheDocument();
    expect(customerApi.update).not.toHaveBeenCalled();
  });
});

describe('the matches in the create form', () => {
  const offered = () =>
    [...screen.getByTestId('customer-match-dropdown').children].map((option) => option.textContent);

  beforeEach(() => {
    stored = [ADA, { ...BERTA, name: 'Adalbert' }, { ...BERTA, id: 'c-3', name: 'Chris' }];
  });

  it('AC-527: are the customers whose name contains the text, in any case', async () => {
    await openCreate();
    await userEvent.type(field.name(), 'aDA');

    await screen.findByTestId('customer-match-dropdown');
    expect(offered()).toEqual(['Ada — 0221-1111', 'Adalbert — 0221-2222']);
  });

  it('AC-527: are not replaced by a late answer for an earlier text', async () => {
    await openCreate();
    const late = deferred<CustomerListResult>();
    customerListMock.mockImplementationOnce(() => late.promise);
    await userEvent.type(field.name(), 'Ada');
    await waitFor(() => expect(customerListMock).toHaveBeenLastCalledWith({ search: 'Ada' }));
    await enter({ name: 'Chris' });
    await screen.findByTestId('customer-match-dropdown');

    await act(async () => late.resolve(ok({ customers: [ADA], total: 1 })));

    expect(offered()).toEqual(['Chris — 0221-2222']);
  });

  it("AC-528: picking one closes the form and opens that customer's edit form", async () => {
    await openCreate();
    await userEvent.type(field.name(), 'Ada');
    await userEvent.click(await screen.findByTestId('customer-match-c-2'));

    expect(screen.queryByTestId('customer-submit')).not.toBeInTheDocument();
    expect(screen.getByTestId('customer-save')).toBeInTheDocument();
    expect(field.name()).toHaveValue('Adalbert');
  });

  describe('AC-877: picking one asks first if another field is filled', () => {
    const pick = async () => userEvent.click(await screen.findByTestId('customer-match-c-2'));
    const answer = (discard: boolean) =>
      act(async () => useConfirmStore.getState().resolve(discard));
    const others = () =>
      [
        ...screen
          .getByTestId('customer-submit')
          .closest('form')!
          .querySelectorAll<HTMLInputElement>('input, textarea'),
      ].filter((input) => input !== field.name());

    it('every field but the name', async () => {
      await openCreate();
      await userEvent.type(field.name(), 'Ada');
      expect(others()).toHaveLength(7);

      for (const input of others()) {
        fireEvent.change(input, { target: { value: 'x' } });
        await userEvent.click(field.name());
        await pick();
        expect(useConfirmStore.getState().message).toBe(STRINGS.ui.discardInputConfirm);
        await answer(false);
        expect(field.name()).toHaveValue('Ada');
        expect(input).toHaveValue('x');
        fireEvent.change(input, { target: { value: '' } });
      }
    });

    it('confirming opens that customer', async () => {
      await openCreate();
      await userEvent.type(field.name(), 'Ada');
      fireEvent.change(others()[0]!, { target: { value: 'x' } });
      await userEvent.click(field.name());
      await pick();

      await answer(true);

      expect(screen.getByTestId('customer-save')).toBeInTheDocument();
      expect(field.name()).toHaveValue('Adalbert');
    });
  });
});

describe('AC-865: CustomerManagement — a second customer of the same name', () => {
  const STORED = 'Müller GmbH';
  const message = (name: string) => STRINGS.customers.duplicateNameConfirm(name);

  /** Types `name` and submits at once: no list of matches has loaded yet. The
   * list answers like the server: names that contain the search text. */
  async function submit(name: string, stored = STORED): Promise<void> {
    customerListMock.mockImplementation(async (...args: unknown[]) => {
      const search = (args[0] as { search?: string } | undefined)?.search;
      return search && stored.toLowerCase().includes(search.toLowerCase())
        ? ok({ customers: [{ id: 'c-1', name: stored } as Customer], total: 1 })
        : emptyList();
    });
    customerCreateMock.mockResolvedValue(ok({ id: 'srv-1', name } as Customer));
    render(<CustomerManagement />, { wrapper: MemoryRouter });
    await userEvent.click(screen.getByTestId('customer-create-button'));
    fireEvent.change(screen.getByTestId('customer-name-input'), { target: { value: name } });
    fireEvent.submit(screen.getByTestId('customer-submit').closest('form')!);
  }

  it.each([
    [STORED, STORED],
    ['MÜLLER gmbh', STORED],
    [`  ${STORED} `, STORED],
    [STORED, ` ${STORED}  `],
  ])(
    'asks before creating "%s" beside "%s" and creates it once confirmed',
    async (name, stored) => {
      await submit(name, stored);
      await waitFor(() => expect(useConfirmStore.getState().isOpen).toBe(true));
      expect(useConfirmStore.getState().message).toBe(message(name.trim()));
      expect(customerCreateMock).not.toHaveBeenCalled();

      await act(async () => useConfirmStore.getState().resolve(true));

      await waitFor(() => expect(customerCreateMock).toHaveBeenCalledTimes(1));
    },
  );

  it('does not ask about the customer an earlier try stored without an answer', async () => {
    customerCreateMock.mockImplementationOnce(async (...args: unknown[]) => {
      customerListMock.mockResolvedValue(ok({ customers: [args[0] as Customer], total: 1 }));
      return networkError();
    });
    render(<CustomerManagement />, { wrapper: MemoryRouter });
    await userEvent.click(screen.getByTestId('customer-create-button'));
    await userEvent.type(screen.getByTestId('customer-name-input'), STORED);
    await userEvent.click(screen.getByTestId('customer-submit'));
    await screen.findByText('Netzwerkfehler');

    customerCreateMock.mockResolvedValue(ok({ id: 'srv-1', name: STORED } as Customer));
    await userEvent.click(screen.getByTestId('customer-submit'));

    await waitFor(() => expect(customerCreateMock).toHaveBeenCalledTimes(2));
    expect(useConfirmStore.getState().isOpen).toBe(false);
  });

  it('creates nothing and keeps the form when the user declines', async () => {
    await submit(STORED);
    await waitFor(() => expect(useConfirmStore.getState().isOpen).toBe(true));

    await act(async () => useConfirmStore.getState().resolve(false));

    expect(customerCreateMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('customer-name-input')).toHaveValue(STORED);
    expect(screen.getByTestId('customer-submit')).toBeEnabled();
  });

  it('does not ask for a name that is only part of a stored one', async () => {
    await submit('Müller');

    await waitFor(() => expect(customerCreateMock).toHaveBeenCalledTimes(1));
    expect(useConfirmStore.getState().isOpen).toBe(false);
  });

  it('creates nothing and shows the error when the stored names cannot be read', async () => {
    render(<CustomerManagement />, { wrapper: MemoryRouter });
    await userEvent.click(screen.getByTestId('customer-create-button'));
    customerListMock.mockResolvedValue(networkError());
    fireEvent.change(screen.getByTestId('customer-name-input'), { target: { value: STORED } });
    fireEvent.submit(screen.getByTestId('customer-submit').closest('form')!);

    expect(await screen.findByText('Netzwerkfehler')).toBeInTheDocument();
    expect(customerCreateMock).not.toHaveBeenCalled();
  });
});

describe('CustomerManagement — open name matches', () => {
  it('Escape closes the list and keeps the form with its input (AC-856, #1457)', async () => {
    customerListMock.mockResolvedValue(
      ok({ customers: [{ id: 'c-1', name: 'Ada Lovelace' } as Customer], total: 1 }),
    );
    render(<CustomerManagement />, { wrapper: MemoryRouter });
    await userEvent.click(screen.getByTestId('customer-create-button'));
    await userEvent.type(screen.getByTestId('customer-name-input'), 'Ada');
    await screen.findByTestId('customer-match-dropdown');

    await userEvent.keyboard('{Escape}');

    expect(screen.queryByTestId('customer-match-dropdown')).not.toBeInTheDocument();
    expect(screen.getByTestId('customer-name-input')).toHaveValue('Ada');
  });
});

describe('AC-757: CustomerManagement — a dialog is locked while its save is in flight', () => {
  it('locks the create form, its name matches included', async () => {
    const create = deferred<CustomerCreateResult>();
    customerCreateMock.mockReturnValue(create.promise);
    customerListMock.mockResolvedValue(
      ok({ customers: [{ id: 'c-1', name: 'Adalbert' } as Customer], total: 1 }),
    );

    render(<CustomerManagement />, { wrapper: MemoryRouter });
    await userEvent.click(screen.getByTestId('customer-create-button'));
    // Enter submits with the match list open; picking a match would close the form.
    await userEvent.type(screen.getByTestId('customer-name-input'), 'Ada');
    await screen.findByTestId('customer-match-c-1');
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(customerCreateMock).toHaveBeenCalledTimes(1));

    await expectDialogLocked(screen.getByTestId('customer-name-input').closest('form')!);
    expect(screen.queryByTestId('customer-match-c-1')).toBeNull();

    await act(async () => create.resolve(ok({ id: 'srv-1', name: 'Neukunde' } as Customer)));
  });

  it('locks the edit form', async () => {
    const stored = { id: 'c-1', name: 'Ada', address: null, version: 1 } as Customer;
    const update = deferred<ApiResult<Customer>>();
    vi.mocked(customerApi.update).mockReturnValue(update.promise);
    customerListMock.mockResolvedValue(ok({ customers: [stored], total: 1 }));

    render(<CustomerManagement />, { wrapper: MemoryRouter });
    await userEvent.click(await screen.findByText('Ada'));
    await userEvent.click(screen.getByTestId('customer-save'));
    await waitFor(() => expect(customerApi.update).toHaveBeenCalledTimes(1));

    await expectDialogLocked(screen.getByTestId('customer-save').closest('form')!);

    await act(async () => update.resolve(ok(stored)));
  });
});

describe('the customer list', () => {
  it('AC-524: shows only the customers the search text matches', async () => {
    render(<CustomerManagement />, { wrapper: MemoryRouter });
    await screen.findByText('Ada');

    // A trailing space is no part of the search.
    await userEvent.type(screen.getByTestId('customer-search'), 'bert ');

    await waitFor(() => expect(rows().map(([name]) => name)).toEqual(['Berta']));
  });

  it('AC-524: a late answer for an earlier text does not replace the list', async () => {
    render(<CustomerManagement />, { wrapper: MemoryRouter });
    await screen.findByText('Ada');
    const late = deferred<CustomerListResult>();
    customerListMock.mockImplementationOnce(() => late.promise);
    const calls = customerListMock.mock.calls.length;
    await userEvent.type(screen.getByTestId('customer-search'), 'Ad');
    await waitFor(() => expect(customerListMock).toHaveBeenCalledTimes(calls + 1));
    await userEvent.clear(screen.getByTestId('customer-search'));
    await userEvent.type(screen.getByTestId('customer-search'), 'Berta');
    await waitFor(() => expect(rows().map(([name]) => name)).toEqual(['Berta']));

    await act(async () => late.resolve(ok({ customers: [ADA], total: 1 })));

    expect(rows().map(([name]) => name)).toEqual(['Berta']);
  });

  it.each([
    [STRINGS.ui.name, 'name', 'city'],
    [STRINGS.ui.phone, 'phone', 'name'],
    [STRINGS.ui.email, 'email', 'name'],
    [STRINGS.ui.city, 'city', 'name'],
  ] as const)('AC-869: a click on %s sorts by that column', async (header, sortBy, before) => {
    useCustomerStore.setState({ sortBy: before });
    render(<CustomerManagement />, { wrapper: MemoryRouter });
    await screen.findByText('Ada');
    customerListMock.mockResolvedValue(ok({ customers: [BERTA, ADA], total: 2 }));

    const cell = screen.getByRole('columnheader', { name: new RegExp(header) });
    await userEvent.click(within(cell).getByRole('button'));

    await waitFor(() => expect(rows().map(([name]) => name)).toEqual(['Berta', 'Ada']));
    expect(customerListMock).toHaveBeenLastCalledWith({ sortBy, sortDir: 'asc' });
  });

  it("AC-526: a click on a row opens that customer's edit form", async () => {
    await openEdit('Berta');

    expect(screen.getByTestId('customer-save')).toBeInTheDocument();
    expect(field.name()).toHaveValue('Berta');
  });

  it('AC-872: a failed load shows the error, not an empty list', async () => {
    customerListMock.mockResolvedValue(failed('Laden fehlgeschlagen'));
    render(<CustomerManagement />, { wrapper: MemoryRouter });

    expect(await screen.findByText('Laden fehlgeschlagen')).toBeInTheDocument();
    expect(screen.queryByText(STRINGS.ui.noResults)).not.toBeInTheDocument();
  });
});

describe('deleting a customer', () => {
  /** Clicks Löschen in Berta's row; the server knows `archivedProjectCount`. */
  async function startDelete(archivedProjectCount = 0): Promise<string> {
    customerGetMock.mockImplementation(async (id) =>
      ok({ ...stored.find((c) => c.id === id)!, archivedProjectCount }),
    );
    render(<CustomerManagement />, { wrapper: MemoryRouter });
    const row = (await screen.findByText('Berta')).closest('tr')!;
    await userEvent.click(within(row).getByRole('button', { name: STRINGS.ui.delete }));
    await waitFor(() => expect(useConfirmStore.getState().isOpen).toBe(true));
    return useConfirmStore.getState().message;
  }
  const answer = (confirmed: boolean) =>
    act(async () => useConfirmStore.getState().resolve(confirmed));

  it('AC-871: the confirmation names the customer', async () => {
    expect(await startDelete()).toBe('Berta wirklich löschen?');
    await answer(false);
  });

  it.each([
    [1, '1 archiviertes Projekt wird '],
    [2, '2 archivierte Projekte werden '],
  ])('AC-534, AC-871: it also warns about %d archived projects', async (count, warning) => {
    const message = await startDelete(count);
    expect(message).toContain('Berta wirklich löschen?');
    expect(message).toContain(warning);
    await answer(false);
  });

  it('AC-530: once confirmed, removes that customer, and no edit form opens', async () => {
    await startDelete();
    await answer(true);

    await waitFor(() => expect(rows().map(([name]) => name)).toEqual(['Ada']));
    expect(stored).toEqual([ADA]);
    expect(screen.queryByTestId('customer-save')).not.toBeInTheDocument();
  });

  it('AC-530: deletes nothing when declined', async () => {
    await startDelete();
    await answer(false);

    expect(stored).toEqual([ADA, BERTA]);
  });

  it('AC-755: a refused delete shows the error and keeps the customer listed', async () => {
    customerDeleteMock.mockResolvedValue(failed(STRINGS.customers.hasProjects));
    await startDelete();
    await answer(true);

    expect(await screen.findByText(STRINGS.customers.hasProjects)).toBeInTheDocument();
    expect(rows().map(([name]) => name)).toEqual(['Ada', 'Berta']);
  });
});

describe('AC-533: CustomerManagement — archived-project count fails to load', () => {
  it('shows the error and opens no confirmation', async () => {
    customerListMock.mockResolvedValue(
      ok({ customers: [{ id: 'c-1', name: 'Ada' } as Customer], total: 1 }),
    );
    customerGetMock.mockResolvedValue({
      ok: false,
      error: { code: 'SERVER_ERROR', message: 'Laden fehlgeschlagen' },
      category: 'server_error',
      sessionExpired: false,
    });

    render(<CustomerManagement />, { wrapper: MemoryRouter });

    await userEvent.click(await screen.findByRole('button', { name: STRINGS.ui.delete }));

    expect(await screen.findByText('Laden fehlgeschlagen')).toBeInTheDocument();
    expect(customerGetMock).toHaveBeenCalledTimes(1);
    expect(useConfirmStore.getState().isOpen).toBe(false);
  });
});

describe('CustomerManagement — stale write', () => {
  const STALE: ApiResult<never> = {
    ok: false,
    error: { code: 'VERSION_CONFLICT', message: 'Veraltet' },
    category: 'server_error',
    sessionExpired: false,
  };
  /** Another user changed every field but the notes. */
  const THEIRS: Customer = {
    ...ADA,
    name: 'Ada Neu',
    phone: '0222-3333',
    email: 'neu@example.de',
    address: { street: 'Neue Str. 2', zip: '10115', city: 'Berlin' },
    ustId: null,
    version: 4,
  };
  const values = () =>
    [
      ...screen
        .getByTestId('customer-save')
        .closest('form')!
        .querySelectorAll<HTMLInputElement>('input, textarea'),
    ].map((input) => input.value);
  const enter = (input: HTMLElement, value: string) =>
    fireEvent.change(input, { target: { value } });
  const save = () => userEvent.click(screen.getByTestId('customer-save'));
  const sent = () => vi.mocked(customerApi.update).mock.calls;

  it('AC-379: keeps what the user changed, shows what else changed, and sends nothing more', async () => {
    await openEdit('Ada');
    const phone = screen.getByLabelText(STRINGS.ui.phone);
    const ustId = screen.getByTestId('customer-ustid-input');
    const notes = screen.getByTestId('customer-notes-input');
    enter(phone, '0333-4444');
    enter(ustId, 'DE999999999');
    enter(notes, 'Meine Notiz');
    // A live refresh behind the open form brings the other user's change.
    stored = [THEIRS, BERTA];
    await act(async () => useCustomerStore.getState().fetchCustomers());
    vi.mocked(customerApi.update).mockResolvedValueOnce(STALE);
    customerGetMock.mockResolvedValue(ok(THEIRS));

    await save();

    expect(
      await screen.findByText(
        'Inzwischen geändert – Ihre Eingaben sind noch nicht gespeichert. Bitte prüfen und erneut speichern.',
      ),
    ).toBeInTheDocument();
    const { street, zip, city } = THEIRS.address!;
    expect(values()).toEqual([
      'Ada Neu',
      street,
      zip,
      city,
      '0333-4444',
      THEIRS.email,
      'DE999999999',
      'Meine Notiz',
    ]);
    expect(phone).toHaveAccessibleDescription('Gespeichert: 0222-3333');
    expect(ustId).toHaveAccessibleDescription('Gespeichert: (leer)');
    expect(screen.getAllByText(/^Gespeichert:/)).toHaveLength(2);
    expect(sent()).toHaveLength(1);

    await save();
    await waitFor(() => expect(sent()).toHaveLength(2));
    expect(sent()[1]).toEqual([
      'c-1',
      4,
      {
        name: 'Ada Neu',
        phone: '0333-4444',
        email: THEIRS.email,
        address: THEIRS.address,
        ustId: 'DE999999999',
        notes: 'Meine Notiz',
      },
    ]);
  });

  it.each([
    { stored: THEIRS.address, hint: 'Gespeichert: Neue Str. 2, 10115 Berlin' },
    { stored: null, hint: 'Gespeichert: (leer)' },
    { stored: ADA.address, hint: '' },
  ])('AC-379: a changed address stays whole: "$hint"', async ({ stored: address, hint }) => {
    await openEdit('Ada');
    const field = (key: string) => screen.getByTestId(`customer-${key}-input`);
    enter(field('street'), 'Meine Str. 3');
    vi.mocked(customerApi.update).mockResolvedValueOnce(STALE);
    customerGetMock.mockResolvedValue(ok({ ...THEIRS, address }));

    await save();

    await screen.findByText(/^Inzwischen geändert/);
    const mine = { ...ADA.address!, street: 'Meine Str. 3' };
    for (const key of ['street', 'zip', 'city'] as const) {
      expect(field(key)).toHaveValue(mine[key]);
      expect(field(key)).toHaveAccessibleDescription(hint);
    }
    expect(screen.queryAllByText(/^Gespeichert:/)).toHaveLength(hint ? 1 : 0);
  });

  it('AC-379: a second stale save keeps the entry made after the first', async () => {
    await openEdit('Ada');
    const phone = screen.getByLabelText(STRINGS.ui.phone);
    enter(phone, '0333-4444');
    vi.mocked(customerApi.update).mockResolvedValue(STALE);
    customerGetMock.mockResolvedValueOnce(ok(THEIRS));
    await save();
    await screen.findByText('Gespeichert: 0222-3333');
    // Back to what the form opened with: an entry against their change.
    enter(phone, ADA.phone!);
    customerGetMock.mockResolvedValueOnce(ok({ ...THEIRS, phone: '0555-6666', version: 5 }));

    await save();

    await screen.findByText('Gespeichert: 0555-6666');
    expect(phone).toHaveValue(ADA.phone);

    // The next change is to another field.
    const email = 'neu@example.com';
    customerGetMock.mockResolvedValueOnce(ok({ ...THEIRS, phone: '0555-6666', email, version: 6 }));
    await save();
    await screen.findByDisplayValue(email);
    expect(phone).toHaveAccessibleDescription('Gespeichert: 0555-6666');

    enter(phone, '0555-6666');
    expect(phone).not.toHaveAccessibleDescription();
  });

  it('AC-379: if the current values cannot be loaded, the entries stay', async () => {
    await openEdit('Ada');
    const phone = screen.getByLabelText(STRINGS.ui.phone);
    enter(phone, '0333-4444');
    vi.mocked(customerApi.update).mockResolvedValue(STALE);
    customerGetMock.mockResolvedValue(failed('Laden fehlgeschlagen'));

    await save();

    expect(await screen.findByText(STRINGS.errors.mutationFailed)).toBeInTheDocument();
    expect(phone).toHaveValue('0333-4444');
    expect(phone).not.toHaveAccessibleDescription();
  });
});

describe('CustomerManagement — IDEMPOTENCY_CONFLICT (AC-762)', () => {
  it('AC-762: closes the create form and refreshes the list', async () => {
    customerCreateMock.mockResolvedValueOnce({
      ok: false,
      error: {
        code: 'IDEMPOTENCY_CONFLICT',
        message: 'Diese Anfrage-ID wurde bereits mit abweichenden Daten verwendet.',
      },
      category: 'server_error',
      sessionExpired: false,
    });
    customerListMock.mockResolvedValue(ok({ customers: [], total: 0 }));

    render(<CustomerManagement />, { wrapper: MemoryRouter });

    await userEvent.click(screen.getByTestId('customer-create-button'));
    await userEvent.type(screen.getByTestId('customer-name-input'), 'Xyz');
    // The stored row appears only through the refresh after the conflict.
    customerListMock.mockResolvedValue(
      ok({
        customers: [{ id: 'c-1', name: 'Already Here' } as Customer],
        total: 1,
      }),
    );
    await userEvent.click(screen.getByTestId('customer-submit'));

    await waitFor(() => {
      expect(screen.queryByTestId('customer-submit')).not.toBeInTheDocument();
    });
    expect(
      screen.getByText('Diese Anfrage-ID wurde bereits mit abweichenden Daten verwendet.'),
    ).toBeInTheDocument();
    expect(await screen.findByText('Already Here')).toBeInTheDocument();
  });
});
