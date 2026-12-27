/**
 * Component tests for CustomerManagement covering the new behavior
 * introduced with the idempotent create / autocomplete work:
 *
 *   - UUID is stable across re-renders of the same form instance.
 *   - UUID is regenerated across open→close→open cycles.
 *   - Name autocomplete debounces and dedupes rapid keystrokes.
 *   - Clicking a dropdown match closes the create form and opens the
 *     edit form for that customer.
 *   - IDEMPOTENCY_CONFLICT closes the form and surfaces the message (AC-762).
 *
 * The API client is stubbed at module boundary; the real stores run
 * so their observable behavior (`createCustomer` returning an outcome,
 * `searchCustomers` delegating to the API) is exercised end-to-end
 * within the component tree.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ApiResult } from '@/api/client';
import type { Customer } from '@/domain/types';
import { STRINGS } from '@/config/strings';
import { deferred, expectDialogLocked } from '@/test/dialogInFlight';

type CustomerCreateResult = ApiResult<Customer>;
type CustomerListResult = ApiResult<{ customers: Customer[]; total: number }>;

const customerCreateMock = vi.fn<() => Promise<CustomerCreateResult>>();
const customerListMock = vi.fn<() => Promise<CustomerListResult>>();
const customerGetMock = vi.fn<() => Promise<ApiResult<Customer>>>();

vi.mock('@/api/client', () => ({
  customerApi: {
    list: (...args: unknown[]) =>
      customerListMock(...(args as Parameters<typeof customerListMock>)),
    create: (...args: unknown[]) =>
      customerCreateMock(...(args as Parameters<typeof customerCreateMock>)),
    get: (...args: unknown[]) => customerGetMock(...(args as Parameters<typeof customerGetMock>)),
    update: vi.fn(),
    delete: vi.fn(),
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

beforeEach(() => {
  customerCreateMock.mockReset();
  customerListMock.mockReset();
  customerListMock.mockResolvedValue(emptyList());
  customerGetMock.mockReset();
  vi.mocked(customerApi.update).mockReset();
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

describe('CustomerManagement — create form UUID lifecycle', () => {
  it('keeps the same id across re-renders and retries of one form instance', async () => {
    customerCreateMock
      .mockResolvedValueOnce({
        ok: false,
        error: { code: 'VALIDATION_ERROR', message: 'Fehler' },
        category: 'validation',
        sessionExpired: false,
      })
      .mockResolvedValueOnce(ok({ id: 'srv-1', name: 'Ada' } as Customer));

    const { rerender } = render(<CustomerManagement />);

    await userEvent.click(screen.getByTestId('customer-create-button'));
    const nameInput = screen.getByTestId('customer-name-input');
    await userEvent.type(nameInput, 'Ada');

    const submit = screen.getByTestId('customer-submit');

    // First submission — validation error keeps the form open.
    await userEvent.click(submit);
    await waitFor(() => expect(customerCreateMock).toHaveBeenCalledTimes(1));

    // Force an external re-render between attempts. If the implementation
    // regresses and pulls the UUID into a render-time expression instead
    // of a stable state slot, the second submit would carry a different
    // id — this assertion would catch that. (`useState(crypto.randomUUID())`
    // would also survive this check because its initializer runs once, so
    // the test intentionally exercises both mechanisms as equivalent.)
    rerender(<CustomerManagement />);

    await userEvent.click(submit);
    await waitFor(() => expect(customerCreateMock).toHaveBeenCalledTimes(2));

    const calls = customerCreateMock.mock.calls as unknown as Array<[{ id: string }]>;
    const firstId = calls[0][0].id;
    const secondId = calls[1][0].id;
    expect(firstId).toBeTruthy();
    expect(firstId).toBe(secondId);
  });

  it('regenerates the id across open → close → open cycles', async () => {
    customerCreateMock.mockResolvedValue(ok({ id: 'srv-1', name: 'Ada' } as Customer));

    render(<CustomerManagement />);

    // First cycle.
    await userEvent.click(screen.getByTestId('customer-create-button'));
    await userEvent.type(screen.getByTestId('customer-name-input'), 'Ada');
    await userEvent.click(screen.getByTestId('customer-submit'));
    await waitFor(() => expect(customerCreateMock).toHaveBeenCalledTimes(1));

    // Second cycle — fresh open.
    await userEvent.click(screen.getByTestId('customer-create-button'));
    await userEvent.type(screen.getByTestId('customer-name-input'), 'Bert');
    await userEvent.click(screen.getByTestId('customer-submit'));
    await waitFor(() => expect(customerCreateMock).toHaveBeenCalledTimes(2));

    const calls = customerCreateMock.mock.calls as unknown as Array<[{ id: string }]>;
    const firstId = calls[0][0].id;
    const secondId = calls[1][0].id;
    expect(firstId).not.toBe(secondId);
  });
});

describe('CustomerManagement — name autocomplete', () => {
  it('debounces rapid keystrokes into a single API call', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<CustomerManagement />);

      // Initial fetchCustomers on mount — one call with undefined search.
      await waitFor(() => expect(customerListMock).toHaveBeenCalled());
      customerListMock.mockClear();
      customerListMock.mockResolvedValue(
        ok({ customers: [{ id: 'c-1', name: 'Ada' } as Customer], total: 1 }),
      );

      // We need to drive the form via the real UI, but with fake timers
      // userEvent deadlocks on waitForNextUpdate. Fall back to fireEvent.
      fireEvent.click(screen.getByTestId('customer-create-button'));
      const nameInput = screen.getByTestId('customer-name-input');
      fireEvent.change(nameInput, { target: { value: 'A' } });
      fireEvent.change(nameInput, { target: { value: 'Ad' } });
      fireEvent.change(nameInput, { target: { value: 'Ada' } });

      // Before the debounce window expires, no call.
      expect(customerListMock).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });

      // Exactly one call went out, for the final value.
      expect(customerListMock).toHaveBeenCalledTimes(1);
      expect(customerListMock).toHaveBeenCalledWith({ search: 'Ada' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('clicking a match closes create and opens edit for that customer', async () => {
    customerListMock.mockResolvedValue(
      ok({
        customers: [{ id: 'c-1', name: 'Ada Lovelace', phone: '123' } as Customer],
        total: 1,
      }),
    );

    render(<CustomerManagement />);

    await userEvent.click(screen.getByTestId('customer-create-button'));
    await userEvent.type(screen.getByTestId('customer-name-input'), 'Ada');

    const match = await screen.findByTestId('customer-match-c-1');
    await userEvent.click(match);

    // Edit form: the save button is visible; the submit (create) button
    // is not. The name input is prefilled with the match's name.
    await waitFor(() => {
      expect(screen.queryByTestId('customer-submit')).not.toBeInTheDocument();
      expect(screen.getByTestId('customer-save')).toBeInTheDocument();
    });
    expect((screen.getByTestId('customer-name-input') as HTMLInputElement).value).toBe(
      'Ada Lovelace',
    );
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
    render(<CustomerManagement />);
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
    render(<CustomerManagement />);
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

  it('does not ask for a name that only contains a stored one', async () => {
    await submit(`${STORED} Süd`);

    await waitFor(() => expect(customerCreateMock).toHaveBeenCalledTimes(1));
    expect(useConfirmStore.getState().isOpen).toBe(false);
  });

  it('creates nothing and shows the error when the stored names cannot be read', async () => {
    render(<CustomerManagement />);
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
    render(<CustomerManagement />);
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

    render(<CustomerManagement />);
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

    render(<CustomerManagement />);
    await userEvent.click(await screen.findByText('Ada'));
    await userEvent.click(screen.getByTestId('customer-save'));
    await waitFor(() => expect(customerApi.update).toHaveBeenCalledTimes(1));

    await expectDialogLocked(screen.getByTestId('customer-save').closest('form')!);

    await act(async () => update.resolve(ok(stored)));
  });
});

describe('AC-524: CustomerManagement — list search', () => {
  it('debounces typing in the toolbar search and refetches with the search param', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<CustomerManagement />);

      // Mount fetch goes out with the default sort baseline.
      await waitFor(() => expect(customerListMock).toHaveBeenCalled());
      customerListMock.mockClear();
      customerListMock.mockResolvedValue(ok({ customers: [], total: 0 }));

      const searchInput = screen.getByTestId('customer-search');
      fireEvent.change(searchInput, { target: { value: 'M' } });
      fireEvent.change(searchInput, { target: { value: 'Mu' } });
      fireEvent.change(searchInput, { target: { value: 'Mue' } });

      // No fetch before the debounce window expires.
      expect(customerListMock).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });

      // One coalesced call carrying the final value plus the active sort.
      expect(customerListMock).toHaveBeenCalledTimes(1);
      expect(customerListMock).toHaveBeenCalledWith({
        search: 'Mue',
        sortBy: 'name',
        sortDir: 'asc',
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('AC-525: CustomerManagement — sortable headers', () => {
  it('clicking a header refetches with that column ascending', async () => {
    render(<CustomerManagement />);

    await waitFor(() => expect(customerListMock).toHaveBeenCalled());
    customerListMock.mockClear();
    customerListMock.mockResolvedValue(ok({ customers: [], total: 0 }));

    await userEvent.click(screen.getByTestId('customer-sort-phone'));

    await waitFor(() => expect(customerListMock).toHaveBeenCalledTimes(1));
    expect(customerListMock).toHaveBeenCalledWith({ sortBy: 'phone', sortDir: 'asc' });
  });

  it('second click on the active header flips direction to descending', async () => {
    render(<CustomerManagement />);

    await waitFor(() => expect(customerListMock).toHaveBeenCalled());
    customerListMock.mockClear();
    customerListMock.mockResolvedValue(ok({ customers: [], total: 0 }));

    // First click: switch to phone ASC.
    await userEvent.click(screen.getByTestId('customer-sort-phone'));
    await waitFor(() => expect(customerListMock).toHaveBeenCalledTimes(1));

    // Second click on the same header: flip to DESC.
    await userEvent.click(screen.getByTestId('customer-sort-phone'));
    await waitFor(() => expect(customerListMock).toHaveBeenCalledTimes(2));
    expect(customerListMock).toHaveBeenLastCalledWith({ sortBy: 'phone', sortDir: 'desc' });
  });

  it('clicking a different header resets direction to ascending', async () => {
    render(<CustomerManagement />);

    await waitFor(() => expect(customerListMock).toHaveBeenCalled());
    customerListMock.mockClear();
    customerListMock.mockResolvedValue(ok({ customers: [], total: 0 }));

    // Activate phone DESC first.
    await userEvent.click(screen.getByTestId('customer-sort-phone'));
    await userEvent.click(screen.getByTestId('customer-sort-phone'));
    await waitFor(() => expect(customerListMock).toHaveBeenCalledTimes(2));

    // Now switch to email — must come back as ASC, not inherit DESC.
    await userEvent.click(screen.getByTestId('customer-sort-email'));
    await waitFor(() => expect(customerListMock).toHaveBeenCalledTimes(3));
    expect(customerListMock).toHaveBeenLastCalledWith({ sortBy: 'email', sortDir: 'asc' });
  });
});

describe('CustomerManagement — delete confirmation', () => {
  const opensConfirmWith = async (archivedProjectCount: number) => {
    customerListMock.mockResolvedValue(
      ok({ customers: [{ id: 'c-1', name: 'Ada' } as Customer], total: 1 }),
    );
    customerGetMock.mockResolvedValue(
      ok({ id: 'c-1', name: 'Ada', archivedProjectCount } as Customer & {
        archivedProjectCount: number;
      }),
    );

    render(<CustomerManagement />);
    await userEvent.click(await screen.findByRole('button', { name: STRINGS.ui.delete }));

    await waitFor(() => expect(useConfirmStore.getState().isOpen).toBe(true));
    const { message } = useConfirmStore.getState();
    await act(async () => {
      useConfirmStore.getState().resolve(false);
    });
    return message;
  };

  it.each([
    [1, '1 archiviertes Projekt wird '],
    [2, '2 archivierte Projekte werden '],
  ])(
    'AC-534, #1497: names the customer and warns about its %d archived projects',
    async (count, warning) => {
      const message = await opensConfirmWith(count);
      expect(message).toContain('Ada');
      expect(message).toContain(warning);
    },
  );

  it('AC-535: without archived projects, names the customer', async () => {
    expect(await opensConfirmWith(0)).toBe(STRINGS.ui.deleteConfirm('Ada'));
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

    render(<CustomerManagement />);

    await userEvent.click(await screen.findByRole('button', { name: STRINGS.ui.delete }));

    expect(await screen.findByText('Laden fehlgeschlagen')).toBeInTheDocument();
    expect(customerGetMock).toHaveBeenCalledTimes(1);
    expect(useConfirmStore.getState().isOpen).toBe(false);
  });
});

describe('CustomerManagement — address group and optional fields', () => {
  const STORED: Customer = {
    id: 'c-1',
    name: 'Ada',
    phone: null,
    email: null,
    address: { street: 'Hauptstr. 1', zip: '50667', city: 'Köln' },
    ustId: 'DE123456789',
    notes: 'Kontakt über Empfehlung',
    version: 3,
    createdAt: '2026-03-30T00:00:00Z',
    updatedAt: '2026-03-30T00:00:00Z',
    createdBy: null,
    updatedBy: null,
  };

  const openCreate = async () => {
    render(<CustomerManagement />);
    await userEvent.click(screen.getByTestId('customer-create-button'));
    await userEvent.type(screen.getByTestId('customer-name-input'), 'Neu');
  };

  const openEdit = async () => {
    customerListMock.mockResolvedValue(ok({ customers: [STORED], total: 1 }));
    render(<CustomerManagement />);
    await userEvent.click(await screen.findByText('Ada'));
  };

  it('AC-521: the create form names a partial address and sends nothing', async () => {
    await openCreate();
    await userEvent.type(screen.getByTestId('customer-city-input'), 'Köln');
    await userEvent.click(screen.getByTestId('customer-submit'));

    expect(await screen.findByText(STRINGS.customers.addressPartial)).toBeInTheDocument();
    expect(customerCreateMock).not.toHaveBeenCalled();
  });

  it('AC-521: the edit form names a partial address and sends nothing', async () => {
    await openEdit();
    await userEvent.clear(screen.getByTestId('customer-zip-input'));
    await userEvent.click(screen.getByTestId('customer-save'));

    expect(await screen.findByText(STRINGS.customers.addressPartial)).toBeInTheDocument();
    expect(customerApi.update).not.toHaveBeenCalled();
  });

  it('data-model.md §5.6: an address group of only whitespace stays no address', async () => {
    customerCreateMock.mockResolvedValueOnce(ok({ id: 'srv-1', name: 'Neu' } as Customer));
    await openCreate();
    await userEvent.type(screen.getByTestId('customer-street-input'), '   ');
    await userEvent.click(screen.getByTestId('customer-submit'));

    await waitFor(() => expect(customerCreateMock).toHaveBeenCalledTimes(1));
    expect(customerCreateMock).toHaveBeenCalledWith(expect.objectContaining({ address: null }));
  });

  it('AC-522: the create form sends USt-IdNr. and notes', async () => {
    customerCreateMock.mockResolvedValueOnce(ok({ id: 'srv-1', name: 'Neu' } as Customer));
    await openCreate();
    await userEvent.type(screen.getByTestId('customer-ustid-input'), ' DE123456789 ');
    await userEvent.type(screen.getByTestId('customer-notes-input'), 'Hinterhof');
    await userEvent.click(screen.getByTestId('customer-submit'));

    await waitFor(() => expect(customerCreateMock).toHaveBeenCalledTimes(1));
    expect(customerCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({ ustId: 'DE123456789', notes: 'Hinterhof' }),
    );
  });

  it('AC-522: the edit form shows USt-IdNr. and notes and saves them back unchanged', async () => {
    vi.mocked(customerApi.update).mockResolvedValue(ok(STORED));
    await openEdit();

    expect(screen.getByTestId('customer-ustid-input')).toHaveValue('DE123456789');
    expect(screen.getByTestId('customer-notes-input')).toHaveValue('Kontakt über Empfehlung');
    await userEvent.click(screen.getByTestId('customer-save'));

    await waitFor(() => expect(customerApi.update).toHaveBeenCalledTimes(1));
    expect(customerApi.update).toHaveBeenCalledWith(
      'c-1',
      3,
      expect.objectContaining({ ustId: 'DE123456789', notes: 'Kontakt über Empfehlung' }),
    );
  });

  it('AC-519: an emptied USt-IdNr. or notes becomes empty', async () => {
    vi.mocked(customerApi.update).mockResolvedValue(ok(STORED));
    await openEdit();
    await userEvent.clear(screen.getByTestId('customer-ustid-input'));
    await userEvent.clear(screen.getByTestId('customer-notes-input'));
    await userEvent.click(screen.getByTestId('customer-save'));

    await waitFor(() => expect(customerApi.update).toHaveBeenCalledTimes(1));
    expect(customerApi.update).toHaveBeenCalledWith(
      'c-1',
      3,
      expect.objectContaining({ ustId: null, notes: null }),
    );
  });
});

describe('CustomerManagement — stale write', () => {
  it('AC-379: a stale save shows the message and the current values, and sends nothing more', async () => {
    const stored = {
      id: 'c-1',
      name: 'Ada',
      phone: null,
      email: null,
      address: null,
      ustId: 'DE111111111',
      notes: 'Alt',
      version: 1,
    } as Customer;
    customerListMock.mockResolvedValue(ok({ customers: [stored], total: 1 }));
    vi.mocked(customerApi.update).mockResolvedValue({
      ok: false,
      error: { code: 'VERSION_CONFLICT', message: 'Veraltet' },
      category: 'server_error',
      sessionExpired: false,
    });
    const fresh = {
      ...stored,
      name: 'Ada Neu',
      phone: '0222-3333',
      email: 'neu@example.de',
      address: { street: 'Neue Str. 2', zip: '50667', city: 'Köln' },
      ustId: 'DE222222222',
      notes: 'Neu',
      version: 2,
    };
    customerGetMock.mockResolvedValue(ok(fresh));

    render(<CustomerManagement />);
    await userEvent.click(await screen.findByText('Ada'));
    // A live refresh behind the open form brings the other user's change.
    customerListMock.mockResolvedValue(ok({ customers: [fresh], total: 1 }));
    await act(async () => useCustomerStore.getState().fetchCustomers());
    await userEvent.click(screen.getByTestId('customer-save'));

    await waitFor(() =>
      expect(screen.getByTestId('customer-ustid-input')).toHaveValue('DE222222222'),
    );
    const fields = screen.getByTestId('customer-save').closest('form')!;
    const values = [...fields.querySelectorAll<HTMLInputElement>('input, textarea')].map(
      (field) => field.value,
    );
    expect(values.sort()).toEqual(
      [fresh.name, fresh.phone, fresh.email, ...Object.values(fresh.address)]
        .concat(fresh.ustId, fresh.notes)
        .sort(),
    );
    expect(screen.getByText('Veraltet')).toBeInTheDocument();
    const sentVersions = () =>
      vi.mocked(customerApi.update).mock.calls.map(([, version]) => version);
    expect(sentVersions()).toEqual([1]);

    await userEvent.click(screen.getByTestId('customer-save'));
    await waitFor(() => expect(sentVersions()).toEqual([1, 2]));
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

    render(<CustomerManagement />);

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
