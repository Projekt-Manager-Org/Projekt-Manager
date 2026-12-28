/**
 * The email intake dialog: paste, extract, review, save.
 *
 * The API client is replaced by a small server that keeps `customers` and
 * `projects`; the real stores run. What the extraction route answers is
 * tested in src/server/__tests__/extract.test.ts.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ApiResult, ExtractionResult } from '@/api/client';
import type { Customer, Project } from '@/domain/types';
import { STRINGS } from '@/config/strings';
import { deferred, expectDialogLocked } from '@/test/dialogInFlight';

type ListResult = ApiResult<{ customers: Customer[]; total: number }>;

const extractMock = vi.fn<(text: string) => Promise<ApiResult<ExtractionResult>>>();
const customerListMock = vi.fn<(params?: { search?: string }) => Promise<ListResult>>();
const customerCreateMock = vi.fn<(body: Partial<Customer>) => Promise<ApiResult<Customer>>>();
const nextNumberMock = vi.fn<() => Promise<ApiResult<{ number: string | null }>>>();
const projectCreateMock = vi.fn<(body: Partial<Project>) => Promise<ApiResult<Project>>>();

vi.mock('@/api/client', () => ({
  extractApi: { extract: (text: string) => extractMock(text) },
  customerApi: {
    list: (params?: { search?: string }) => customerListMock(params),
    create: (body: Partial<Customer>) => customerCreateMock(body),
  },
  projectApi: {
    list: async () => ok({ data: projects, total: projects.length }),
    nextNumber: () => nextNumberMock(),
    create: (body: Partial<Project>) => projectCreateMock(body),
  },
  authApi: { me: vi.fn(), login: vi.fn(), logout: vi.fn() },
  userApi: { list: vi.fn() },
}));

const { EmailExtractModal } = await import('@/ui/extraction/EmailExtractModal');
const { useConfirmStore } = await import('@/state/confirmStore');
const { useCustomerStore } = await import('@/state/customerStore');
const { useProjectManagementStore } = await import('@/state/projectManagementStore');
const { useProjectStore } = await import('@/state/projectStore');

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
const FOUND = {
  customer: {
    name: 'Neue Firma',
    phone: '0221 4711',
    email: 'info@neue-firma.de',
    street: 'Kundenstr. 1',
    zip: '10115',
    city: 'Berlin',
  },
  project: {
    title: 'Dachsanierung',
    siteAddress: { street: 'Goethestr. 18', zip: '51103', city: 'Köln' },
  },
};
const NEXT_NUMBER = '2026-020';
const NOTHING: ExtractionResult = {
  customer: { name: null, phone: null, email: null, street: null, zip: null, city: null },
  project: { title: null, siteAddress: null },
};
/** Only a customer name and, unless null, a project title. */
const named = (name: string, title: string | null = 'Dachsanierung'): ExtractionResult => ({
  customer: { ...NOTHING.customer, name },
  project: { title, siteAddress: null },
});

let customers: Customer[];
let projects: Project[];

beforeEach(() => {
  customers = [];
  projects = [];
  extractMock.mockReset();
  customerListMock.mockReset().mockImplementation(async (params) => {
    const found = customers.filter((c) =>
      c.name.toLowerCase().includes(params?.search?.toLowerCase() ?? ''),
    );
    return ok({ customers: found, total: found.length });
  });
  customerCreateMock.mockReset().mockImplementation(async (body) => {
    customers = [...customers, body as Customer];
    return ok(body as Customer);
  });
  nextNumberMock.mockReset().mockResolvedValue(ok({ number: NEXT_NUMBER }));
  projectCreateMock.mockReset().mockImplementation(async (body) => {
    projects = [...projects, body as Project];
    return ok(body as Project);
  });
});

const field = {
  search: () => screen.getByTestId('extract-customer-search'),
  name: () => screen.getByTestId('extract-customer-name'),
  phone: () => screen.getByLabelText(STRINGS.ui.phone),
  email: () => screen.getByLabelText(STRINGS.ui.email),
  // The Baustelle has fields of the same names below the customer's.
  street: () => screen.getAllByLabelText(STRINGS.ui.street)[0]!,
  zip: () => screen.getAllByLabelText(STRINGS.ui.zip)[0]!,
  city: () => screen.getAllByLabelText(STRINGS.ui.city)[0]!,
  number: () => screen.getByTestId('extract-project-number'),
  title: () => screen.getByTestId('extract-project-title'),
  siteStreet: () => screen.getByTestId('project-site-street-input'),
  siteZip: () => screen.getByTestId('project-site-zip-input'),
  siteCity: () => screen.getByTestId('project-site-city-input'),
};
type Field = keyof typeof field;
const siteToggle = () => screen.getByLabelText(STRINGS.projects.siteAddressIdenticalToggle);

async function enter(values: Partial<Record<Field, string>>): Promise<void> {
  for (const [name, value] of Object.entries(values)) {
    await userEvent.clear(field[name as Field]());
    if (value) await userEvent.type(field[name as Field](), value);
  }
}

/** Opens the dialog and starts an extraction. */
async function startExtraction() {
  const onClose = vi.fn();
  render(<EmailExtractModal onClose={onClose} />);
  await userEvent.type(screen.getByTestId('extract-email-input'), 'Anfrage per E-Mail.');
  await userEvent.click(screen.getByTestId('extract-submit'));
  return onClose;
}
/** Opens the review form for `result`. */
async function review(result: ExtractionResult) {
  extractMock.mockResolvedValue(ok(result));
  const onClose = await startExtraction();
  await screen.findByTestId('extract-save');
  await waitFor(() => expect(field.number()).toHaveValue(NEXT_NUMBER));
  return onClose;
}
const save = () => userEvent.click(screen.getByTestId('extract-save'));

/** Picks a customer from the list of matches for the search text shown. */
async function pick(name: string): Promise<void> {
  await waitFor(() => expect(customerListMock).toHaveBeenCalled());
  await userEvent.click(field.search());
  await userEvent.click(await screen.findByText(name));
}

describe('AC-732: the review form', () => {
  /** Every field but the number, which is not found but filled in (AC-894). */
  const shows = () =>
    Object.fromEntries(
      (Object.keys(field) as Field[])
        .filter((name) => name !== 'number')
        .map((name) => [name, (field[name]() as HTMLInputElement).value]),
    );

  it('shows everything the extraction found in the pasted text', async () => {
    await review(FOUND);
    expect(extractMock.mock.calls).toEqual([['Anfrage per E-Mail.']]);

    const { siteAddress, title } = FOUND.project;
    expect(shows()).toEqual({
      ...FOUND.customer,
      search: FOUND.customer.name,
      title,
      siteStreet: siteAddress.street,
      siteZip: siteAddress.zip,
      siteCity: siteAddress.city,
    });
    expect(siteToggle()).not.toBeChecked();
  });

  // Every second field missing, so none can borrow its neighbour's value.
  it.each([
    ['phone', 'street', 'city'],
    ['name', 'email', 'zip'],
  ] as const)('leaves %s, %s and %s empty beside the found ones', async (...missing) => {
    const nulls = Object.fromEntries(missing.map((name) => [name, null]));
    await review({ ...FOUND, customer: { ...FOUND.customer, ...nulls } });

    expect(shows()).toMatchObject({
      ...FOUND.customer,
      ...Object.fromEntries(missing.map((name) => [name, ''])),
    });
  });

  it('leaves everything empty that was not found', async () => {
    await review(NOTHING);

    expect(new Set(Object.values(shows()))).toEqual(new Set(['']));
    expect(siteToggle()).toBeChecked();
  });

  it('shows a Baustelle found without its zip, not the customer address', async () => {
    const { siteAddress } = FOUND.project;
    await review({
      ...FOUND,
      project: { title: null, siteAddress: { ...siteAddress, zip: null } },
    });

    expect(shows()).toMatchObject({
      siteStreet: siteAddress.street,
      siteZip: '',
      siteCity: siteAddress.city,
    });
    expect(siteToggle()).not.toBeChecked();
  });
});

describe('AC-735: saving', () => {
  const CHANGED = {
    name: 'Andere Firma',
    phone: '0170 1',
    email: 'andere@firma.de',
    street: 'Ring 7',
    zip: '50667',
    city: 'Bonn',
    title: 'Fassade',
    number: '2026-XY',
    siteStreet: 'Weg 3',
    siteZip: '53111',
    siteCity: 'Aachen',
  };

  it.each<[string, typeof CHANGED | Record<string, never>, typeof FOUND]>([
    ['what was found', {}, FOUND],
    [
      'what the user changed',
      CHANGED,
      {
        customer: {
          name: CHANGED.name,
          phone: CHANGED.phone,
          email: CHANGED.email,
          street: CHANGED.street,
          zip: CHANGED.zip,
          city: CHANGED.city,
        },
        project: {
          title: CHANGED.title,
          siteAddress: { street: CHANGED.siteStreet, zip: CHANGED.siteZip, city: CHANGED.siteCity },
        },
      },
    ],
  ])('creates the customer and a project for it from %s', async (_, entered, expected) => {
    const onClose = await review(FOUND);
    await enter(entered);
    await save();

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    const { name, phone, email, ...address } = expected.customer;
    expect(customers).toEqual([{ id: expect.any(String), name, phone, email, address }]);
    expect(projects).toEqual([
      {
        id: expect.any(String),
        customerId: customers[0]!.id,
        number: entered.number ?? NEXT_NUMBER,
        ...expected.project,
      },
    ]);
  });

  it('creates no project without a title', async () => {
    const onClose = await review(named('Neue Firma', null));
    await save();

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(customers).toHaveLength(1);
    expect(projects).toEqual([]);
  });

  describe('with stored customers', () => {
    const MATCHES = ['Firma Nord', 'Firma Süd'].map((name) => ({ id: name, name }) as Customer);
    beforeEach(() => {
      customers = MATCHES;
    });

    it('creates no customer when one is selected, and the project for that one', async () => {
      const onClose = await review(named('Firma'));
      await pick('Firma Süd');
      await save();

      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(customers).toEqual(MATCHES);
      expect(projects).toEqual([expect.objectContaining({ customerId: 'Firma Süd' })]);
    });

    it('creates the new customer again once the selected one is typed over', async () => {
      const onClose = await review(named('Firma'));
      await pick('Firma Süd');
      await userEvent.type(field.search(), ' West');
      await save();

      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(customers.map((c) => c.name)).toEqual(['Firma Nord', 'Firma Süd', 'Firma']);
      expect(projects).toEqual([expect.objectContaining({ customerId: customers[2]!.id })]);
    });

    it('gives the new customer its project, not a match of the search', async () => {
      const onClose = await review(named('Firma'));
      await waitFor(() => expect(customerListMock).toHaveBeenCalled());
      await save();

      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(projects).toEqual([expect.objectContaining({ customerId: customers[2]!.id })]);
    });
  });

  it('AC-539, AC-833: the open lists show the new customer and project', async () => {
    const onClose = await review(FOUND);
    await save();
    await waitFor(() => expect(onClose).toHaveBeenCalled());

    await waitFor(() => {
      expect(useCustomerStore.getState().customers).toEqual(customers);
      expect(useProjectManagementStore.getState().projects).toEqual(projects);
      expect(useProjectStore.getState().projects).toEqual(projects);
    });
  });
});

describe('the Baustelle', () => {
  it('AC-483: is sent as none with the toggle on, not as the customer address', async () => {
    await review(FOUND);
    await userEvent.click(siteToggle());
    await save();

    await waitFor(() => expect(projects).toHaveLength(1));
    expect(projects[0]!.siteAddress).toBeNull();
  });

  it('AC-485: is named when partial, and nothing is stored', async () => {
    await review(FOUND);
    await enter({ siteCity: '' });
    await save();

    expect(await screen.findByTestId('extract-project-site-address-error')).toHaveTextContent(
      STRINGS.projects.siteAddressPartial,
    );
    expect([customers, projects]).toEqual([[], []]);
  });
});

it('AC-521: a partial customer address is named, and nothing is stored', async () => {
  await review({ ...FOUND, customer: { ...FOUND.customer, street: null, zip: null } });
  await save();

  expect(await screen.findByText(STRINGS.customers.addressPartial)).toBeInTheDocument();
  expect([customers, projects]).toEqual([[], []]);
});

describe('an existing customer', () => {
  const STORED = { id: 'stored', name: 'Neue Firma' } as Customer;
  beforeEach(() => {
    customers = [STORED];
  });
  const asked = () => waitFor(() => expect(useConfirmStore.getState().isOpen).toBe(true));
  const answer = (confirmed: boolean) =>
    act(async () => useConfirmStore.getState().resolve(confirmed));

  it('AC-865: a second one of the same name is created only once confirmed', async () => {
    const onClose = await review(named('NEUE Firma'));

    await save();
    await asked();
    expect(useConfirmStore.getState().message).toBe(
      STRINGS.customers.duplicateNameConfirm('NEUE Firma'),
    );
    await answer(false);
    expect([customers, projects]).toEqual([[STORED], []]);
    expect(onClose).not.toHaveBeenCalled();

    await save();
    await asked();
    await answer(true);
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(customers).toHaveLength(2);
  });

  it('AC-865: nothing is stored and the error shows when the stored names cannot be read', async () => {
    await review(named('Neue Firma'));
    customerListMock.mockResolvedValue(failed('Netzwerkfehler'));

    await save();

    expect(await screen.findByText('Netzwerkfehler')).toBeInTheDocument();
    expect([customers, projects]).toEqual([[STORED], []]);
  });
});

it('AC-866: a title without a number is refused, naming the number, and nothing is stored', async () => {
  const onClose = await review(FOUND);
  await enter({ number: '' });
  await save();

  expect(await screen.findByText(STRINGS.projects.numberRequired)).toBeInTheDocument();
  expect([customers, projects]).toEqual([[], []]);
  expect(onClose).not.toHaveBeenCalled();
});

describe('AC-866: without a title, saving stores nothing and names the title', () => {
  it.each<[string, ExtractionResult, boolean]>([
    ['with an existing customer selected', named('Neue Firma', null), true],
    ['with a Baustelle', { ...FOUND, project: { ...FOUND.project, title: null } }, false],
  ])('%s', async (_, result, select) => {
    const before = select ? [{ id: 'stored', name: 'Neue Firma' } as Customer] : [];
    customers = before;
    const onClose = await review(result);
    if (select) await pick('Neue Firma');
    await save();

    expect(await screen.findByText(STRINGS.projects.titleRequired)).toBeInTheDocument();
    expect([customers, projects]).toEqual([before, []]);
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('a save that fails', () => {
  it('AC-755: names the refusal of the customer and creates no project', async () => {
    customerCreateMock.mockResolvedValue(failed('Kunde abgelehnt'));
    const onClose = await review(FOUND);
    await save();

    expect(await screen.findByText('Kunde abgelehnt')).toBeInTheDocument();
    expect(projectCreateMock).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('AC-736: keeps the customer when its project fails, and uses it for the next try', async () => {
    projectCreateMock.mockResolvedValueOnce(failed('Projekt abgelehnt'));
    const onClose = await review(FOUND);
    await save();
    expect(await screen.findByText('Projekt abgelehnt')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    await save();

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(customerCreateMock).toHaveBeenCalledTimes(1);
    expect(projects).toEqual([expect.objectContaining({ customerId: customers[0]!.id })]);
  });

  it('AC-736, AC-866: keeps the customer when the user then gives up the project and its Baustelle', async () => {
    projectCreateMock.mockResolvedValue(failed('Projekt abgelehnt'));
    const onClose = await review(FOUND);
    await save();
    await screen.findByText('Projekt abgelehnt');

    await enter({ title: '' });
    await save();
    expect(await screen.findByText(STRINGS.projects.titleRequired)).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    await userEvent.click(siteToggle());
    await save();

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(customerCreateMock).toHaveBeenCalledTimes(1);
  });

  // The server stores the customer both times it is asked, but its first
  // answer is lost: the retry finds a customer of that name, its own (#1496).
  it('AC-811: sends the same ids again after a lost answer, without asking', async () => {
    customerCreateMock.mockImplementationOnce(async (body) => {
      customers = [body as Customer];
      return failed('Netzwerkfehler');
    });
    projectCreateMock.mockResolvedValueOnce(failed('Netzwerkfehler'));
    const onClose = await review(FOUND);
    for (let attempt = 0; attempt < 3; attempt++) await save();

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    const ids = (mock: { mock: { calls: [{ id?: string }][] } }) =>
      mock.mock.calls.map(([body]) => body.id);
    expect(ids(customerCreateMock)).toEqual([customers[0]!.id, customers[0]!.id]);
    expect(ids(projectCreateMock)).toEqual([projects[0]!.id, projects[0]!.id]);
    expect(useConfirmStore.getState().isOpen).toBe(false);
  });
});

describe('closing the dialog', () => {
  const cancel = () => userEvent.click(screen.getByRole('button', { name: STRINGS.ui.cancel }));
  const discard = () => act(async () => useConfirmStore.getState().resolve(true));

  it('AC-757: is not possible while a save is in flight', async () => {
    const create = deferred<ApiResult<Customer>>();
    customerCreateMock.mockReturnValue(create.promise);
    const onClose = await review(FOUND);
    await save();
    await waitFor(() => expect(customerCreateMock).toHaveBeenCalledTimes(1));

    await expectDialogLocked(screen.getByTestId('extract-save').closest('form')!, onClose);

    await act(async () => create.resolve(ok({ id: 'cust-1' } as Customer)));
  });

  it.each([
    ['the cancel button', cancel],
    ['Escape', () => userEvent.keyboard('{Escape}')],
  ])('AC-877: %s asks and closes it while an extraction runs', async (_, close) => {
    extractMock.mockReturnValue(deferred<ApiResult<ExtractionResult>>().promise);
    const onClose = await startExtraction();
    expect(screen.getByTestId('extract-submit')).toBeDisabled();
    expect(screen.getByTestId('extract-email-input')).toBeDisabled();

    await close();
    expect(onClose).not.toHaveBeenCalled();
    await discard();

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('AC-877, AC-739: the cancel button of the review form asks, closes it and stores nothing', async () => {
    const onClose = await review(FOUND);
    await cancel();
    expect(onClose).not.toHaveBeenCalled();
    await discard();

    expect(onClose).toHaveBeenCalledTimes(1);
    expect([customers, projects]).toEqual([[], []]);
  });
});

it('a failed extraction shows the error (ui/email-intake.md §8.12)', async () => {
  extractMock.mockResolvedValue(failed('Extraktion fehlgeschlagen'));
  await startExtraction();

  expect(await screen.findByText('Extraktion fehlgeschlagen')).toBeInTheDocument();
});

describe('the customer search', () => {
  const found = (name: string): ListResult =>
    ok({ customers: [{ id: name, name } as Customer], total: 1 });

  it('does not offer the customers of a late answer for replaced text (#1357)', async () => {
    const late = deferred<ListResult>();
    customerListMock.mockImplementation((params) =>
      params?.search === 'Kramer' ? late.promise : Promise.resolve(found('Weber Immobilien')),
    );
    await review(NOTHING);
    await enter({ search: 'Kramer' });
    await waitFor(() =>
      expect(customerListMock).toHaveBeenCalledWith(expect.objectContaining({ search: 'Kramer' })),
    );
    await enter({ search: 'Weber' });
    await screen.findByText('Weber Immobilien');
    await act(async () => late.resolve(found('Autohaus Kramer')));

    expect(screen.getByText('Weber Immobilien')).toBeInTheDocument();
    expect(screen.queryByText('Autohaus Kramer')).not.toBeInTheDocument();
  });

  it('does not save on Enter (#1456)', async () => {
    await review(FOUND);
    await userEvent.type(field.search(), '{Enter}');

    expect(customerCreateMock).not.toHaveBeenCalled();
  });

  it('AC-856: Escape closes the open list only and keeps the input (#1457)', async () => {
    customers = [{ id: 'c-1', name: 'Weber Immobilien' } as Customer];
    const onClose = await review(NOTHING);
    await enter({ search: 'Weber' });
    await screen.findByText('Weber Immobilien');

    await userEvent.keyboard('{Escape}');

    expect(screen.queryByText('Weber Immobilien')).not.toBeInTheDocument();
    expect(field.search()).toHaveValue('Weber');
    expect(onClose).not.toHaveBeenCalled();
  });
});
