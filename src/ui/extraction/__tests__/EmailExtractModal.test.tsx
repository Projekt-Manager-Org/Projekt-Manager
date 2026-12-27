/**
 * Component tests for the two-step save flow in EmailExtractModal.
 *
 * Covers the partial-failure retry (AC-736): if customer-create succeeds but
 * project-create fails, a retry must NOT replay the customer-create
 * call (either as an idempotent replay or — worse — under a subtly
 * different body that would provoke IDEMPOTENCY_CONFLICT). The fix
 * records the returned customer id so the second attempt skips the
 * customer branch entirely.
 *
 * Also covers AC-521: extraction often yields only part of an address, and
 * AC-735: each save path (new customer, selected customer, no title).
 * AC-757: the review form is locked while its save is in flight.
 * AC-856: its cancel button closes it, and a running extraction does not hold it open.
 * AC-865: an existing customer of the same name.
 * AC-866: a missing title that would lose the inquiry or its Baustelle.
 * AC-811: a retried save carries the ids of the first try.
 * #1017: an empty number field saves the generated number it shows.
 * #1357: a late customer-match response for replaced text is dropped.
 * #1456: Enter in the customer search does not save.
 * #1457: Escape with the customer list open closes only the list.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ApiResult, ExtractionResult } from '@/api/client';
import type { Customer, Project } from '@/domain/types';
import { STRINGS } from '@/config/strings';
import { deferred, expectDialogLocked } from '@/test/dialogInFlight';

type ExtractResult = ApiResult<ExtractionResult>;
type CustomerCreateResult = ApiResult<Customer>;
type ProjectCreateResult = ApiResult<Project>;

const extractMock = vi.fn<() => Promise<ExtractResult>>();
const customerListMock = vi.fn();
const customerCreateMock = vi.fn<() => Promise<CustomerCreateResult>>();
const projectCreateMock = vi.fn<() => Promise<ProjectCreateResult>>();
const projectListMock = vi.fn();

vi.mock('@/api/client', () => ({
  extractApi: {
    extract: (...args: unknown[]) => extractMock(...(args as Parameters<typeof extractMock>)),
  },
  customerApi: {
    list: (...args: unknown[]) =>
      customerListMock(...(args as Parameters<typeof customerListMock>)),
    create: (...args: unknown[]) =>
      customerCreateMock(...(args as Parameters<typeof customerCreateMock>)),
    get: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
  projectApi: {
    list: (...args: unknown[]) => projectListMock(...(args as Parameters<typeof projectListMock>)),
    create: (...args: unknown[]) =>
      projectCreateMock(...(args as Parameters<typeof projectCreateMock>)),
    get: vi.fn(),
    update: vi.fn(),
    updateDates: vi.fn(),
    delete: vi.fn(),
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

const { EmailExtractModal } = await import('@/ui/extraction/EmailExtractModal');
const { useAuthStore } = await import('@/state/authStore');
const { useConfirmStore } = await import('@/state/confirmStore');

function ok<T>(data: T): ApiResult<T> {
  return { ok: true, data };
}

beforeEach(() => {
  extractMock.mockReset();
  customerListMock.mockReset();
  customerCreateMock.mockReset();
  projectCreateMock.mockReset();
  projectListMock.mockReset();
  customerListMock.mockResolvedValue(ok({ customers: [], total: 0 }));
  projectListMock.mockResolvedValue(ok({ data: [], total: 0 }));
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
});

describe('AC-736: EmailExtractModal — two-step save resilience', () => {
  it('does not recreate the customer when the second step fails and the user retries', async () => {
    extractMock.mockResolvedValue(
      ok({
        customer: {
          name: 'Neue Firma',
          phone: null,
          email: null,
          street: null,
          zip: null,
          city: null,
        },
        project: { title: 'Dachsanierung', siteAddress: null },
      }),
    );
    customerCreateMock.mockResolvedValueOnce(ok({ id: 'cust-1', name: 'Neue Firma' } as Customer));

    // First project-create call fails, second succeeds.
    projectCreateMock
      .mockResolvedValueOnce({
        ok: false,
        error: { code: 'SERVER_ERROR', message: 'Fehlgeschlagen' },
        category: 'server_error',
        sessionExpired: false,
      })
      .mockResolvedValueOnce(ok({ id: 'proj-1' } as Project));

    render(<EmailExtractModal onClose={() => {}} />);

    // Stage 1: extract
    await userEvent.type(
      screen.getByTestId('extract-email-input'),
      'Some email body with a request.',
    );
    await userEvent.click(screen.getByTestId('extract-submit'));

    // Stage 2: save — first attempt. Customer succeeds, project fails.
    const saveBtn = await screen.findByTestId('extract-save');
    await userEvent.click(saveBtn);

    await waitFor(() => {
      expect(customerCreateMock).toHaveBeenCalledTimes(1);
      expect(projectCreateMock).toHaveBeenCalledTimes(1);
    });

    // Error surfaced; user retries.
    expect(screen.getByText('Fehlgeschlagen')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('extract-save'));

    await waitFor(() => {
      expect(projectCreateMock).toHaveBeenCalledTimes(2);
    });
    // Customer must NOT have been re-created: the fix sets
    // selectedCustomerId after the first success, so the retry skips
    // step 1. Without the fix, the ref-backed UUID would replay the
    // create (wasted call at minimum, CONFLICT if fields drifted).
    expect(customerCreateMock).toHaveBeenCalledTimes(1);

    // And the retry's project-create used the original customer id.
    const retryCalls = projectCreateMock.mock.calls as unknown as Array<[{ customerId: string }]>;
    expect(retryCalls[1][0].customerId).toBe('cust-1');
  });
});

it('AC-811: EmailExtractModal — a retried save sends the same ids, so nothing is stored twice', async () => {
  extractMock.mockResolvedValue(
    ok({
      customer: {
        name: 'Neue Firma',
        phone: null,
        email: null,
        street: null,
        zip: null,
        city: null,
      },
      project: { title: 'Dachsanierung', siteAddress: null },
    }),
  );
  // Both creates lose their first response.
  const lost = {
    ok: false as const,
    error: { code: 'NETWORK_ERROR', message: 'Netzwerkfehler' },
    category: 'network' as const,
    sessionExpired: false,
  };
  customerCreateMock
    .mockResolvedValueOnce(lost)
    .mockResolvedValueOnce(ok({ id: 'cust-1', name: 'Neue Firma' } as Customer));
  projectCreateMock.mockResolvedValue(lost);
  render(<EmailExtractModal onClose={() => {}} />);
  await userEvent.type(screen.getByTestId('extract-email-input'), 'Anfrage per E-Mail.');
  await userEvent.click(screen.getByTestId('extract-submit'));
  await screen.findByTestId('extract-save');

  for (let attempt = 0; attempt < 3; attempt++) {
    await userEvent.click(screen.getByTestId('extract-save'));
  }

  const ids = (mock: { mock: { calls: unknown[][] } }) =>
    mock.mock.calls.map(([body]) => (body as { id: string }).id);
  const [customerId, projectId] = [ids(customerCreateMock)[0], ids(projectCreateMock)[0]];
  expect(ids(customerCreateMock)).toEqual([customerId, customerId]);
  expect(ids(projectCreateMock)).toEqual([projectId, projectId]);
  expect(customerId).toBeTruthy();
  expect(projectId).toBeTruthy();
});

describe('AC-757: EmailExtractModal — the review form is locked while its save is in flight', () => {
  it('locks the form', async () => {
    extractMock.mockResolvedValue(
      ok({
        customer: {
          name: 'Neue Firma',
          phone: null,
          email: null,
          street: null,
          zip: null,
          city: null,
        },
        project: { title: 'Dachsanierung', siteAddress: null },
      }),
    );
    const create = deferred<CustomerCreateResult>();
    customerCreateMock.mockReturnValue(create.promise);
    projectCreateMock.mockResolvedValue(ok({ id: 'proj-1' } as Project));
    const onClose = vi.fn();

    render(<EmailExtractModal onClose={onClose} />);
    await userEvent.type(screen.getByTestId('extract-email-input'), 'Anfrage per E-Mail.');
    await userEvent.click(screen.getByTestId('extract-submit'));
    await userEvent.click(await screen.findByTestId('extract-save'));
    await waitFor(() => expect(customerCreateMock).toHaveBeenCalledTimes(1));

    await expectDialogLocked(screen.getByTestId('extract-save').closest('form')!, onClose);

    await act(async () => create.resolve(ok({ id: 'cust-1', name: 'Neue Firma' } as Customer)));
  });
});

it('AC-856: EmailExtractModal — the cancel button of the review form closes it and stores nothing', async () => {
  extractMock.mockResolvedValue(
    ok({
      customer: { name: null, phone: null, email: null, street: null, zip: null, city: null },
      project: { title: null, siteAddress: null },
    }),
  );
  const onClose = vi.fn();
  render(<EmailExtractModal onClose={onClose} />);
  await userEvent.type(screen.getByTestId('extract-email-input'), 'Anfrage per E-Mail.');
  await userEvent.click(screen.getByTestId('extract-submit'));
  await userEvent.type(await screen.findByTestId('extract-customer-name'), 'Neue Firma');

  await userEvent.click(screen.getByRole('button', { name: STRINGS.ui.cancel }));

  expect(onClose).toHaveBeenCalledTimes(1);
  expect(customerCreateMock).not.toHaveBeenCalled();
});

describe('AC-732: EmailExtractModal — review form pre-fill', () => {
  it('fills the fields the extraction found and leaves the rest empty', async () => {
    extractMock.mockResolvedValue(
      ok({
        customer: {
          name: 'Neue Firma',
          phone: null,
          email: 'info@neue-firma.de',
          street: null,
          zip: null,
          city: null,
        },
        project: { title: 'Dachsanierung', siteAddress: null },
      }),
    );

    render(<EmailExtractModal onClose={() => {}} />);
    await userEvent.type(screen.getByTestId('extract-email-input'), 'Some email body.');
    await userEvent.click(screen.getByTestId('extract-submit'));

    expect(await screen.findByTestId('extract-customer-name')).toHaveValue('Neue Firma');
    expect(screen.getByTestId('extract-project-title')).toHaveValue('Dachsanierung');
    expect(screen.getByDisplayValue('info@neue-firma.de')).toBeInTheDocument();
    expect(screen.getByTestId('extract-customer-search')).toHaveValue('Neue Firma');
    expect(customerCreateMock).not.toHaveBeenCalled();
    expect(projectCreateMock).not.toHaveBeenCalled();
  });
});

describe('EmailExtractModal — partial customer address', () => {
  it('AC-521: names the partial address and creates neither customer nor project', async () => {
    extractMock.mockResolvedValue(
      ok({
        customer: {
          name: 'Neue Firma',
          phone: null,
          email: null,
          street: null,
          zip: null,
          city: 'Köln',
        },
        project: { title: 'Dachsanierung', siteAddress: null },
      }),
    );

    render(<EmailExtractModal onClose={() => {}} />);
    await userEvent.type(screen.getByTestId('extract-email-input'), 'Anfrage aus Köln.');
    await userEvent.click(screen.getByTestId('extract-submit'));
    await userEvent.click(await screen.findByTestId('extract-save'));

    expect(await screen.findByText(STRINGS.customers.addressPartial)).toBeInTheDocument();
    expect(customerCreateMock).not.toHaveBeenCalled();
    expect(projectCreateMock).not.toHaveBeenCalled();
  });
});

describe('EmailExtractModal — Baustelle', () => {
  const SITE = { street: 'Goethestr. 18', zip: '51103', city: 'Köln' };

  async function reachReview(
    siteAddress: ExtractionResult['project']['siteAddress'] = SITE,
  ): Promise<void> {
    extractMock.mockResolvedValue(
      ok({
        customer: {
          name: 'Neue Firma',
          phone: null,
          email: null,
          street: 'Kundenstr. 1',
          zip: '10115',
          city: 'Berlin',
        },
        project: { title: 'Dachsanierung', siteAddress },
      }),
    );
    customerCreateMock.mockResolvedValue(ok({ id: 'cust-1', name: 'Neue Firma' } as Customer));
    projectCreateMock.mockResolvedValue(ok({ id: 'proj-1' } as Project));
    render(<EmailExtractModal onClose={() => {}} />);
    await userEvent.type(screen.getByTestId('extract-email-input'), 'Baustelle in Köln.');
    await userEvent.click(screen.getByTestId('extract-submit'));
    await screen.findByTestId('extract-save');
  }

  it('AC-484: sends the site address the form shows', async () => {
    await reachReview();
    await userEvent.click(screen.getByTestId('extract-save'));

    await waitFor(() => expect(projectCreateMock).toHaveBeenCalledTimes(1));
    expect(projectCreateMock.mock.lastCall).toEqual([
      expect.objectContaining({ siteAddress: SITE }),
    ]);
  });

  it('AC-483: sends no site address with the toggle on, not the customer address', async () => {
    await reachReview();
    await userEvent.click(screen.getByLabelText(STRINGS.projects.siteAddressIdenticalToggle));
    await userEvent.click(screen.getByTestId('extract-save'));

    await waitFor(() => expect(projectCreateMock).toHaveBeenCalledTimes(1));
    expect(projectCreateMock.mock.lastCall).toEqual([
      expect.objectContaining({ siteAddress: null }),
    ]);
  });

  it('AC-732: shows a Baustelle found without its zip, not the customer address', async () => {
    await reachReview({ ...SITE, zip: null });

    expect(screen.getByLabelText(STRINGS.projects.siteAddressIdenticalToggle)).not.toBeChecked();
    expect(screen.getByTestId('project-site-street-input')).toHaveValue(SITE.street);
    expect(screen.getByTestId('project-site-zip-input')).toHaveValue('');
    expect(screen.getByTestId('project-site-city-input')).toHaveValue(SITE.city);
  });

  it('AC-485: names a partial site address and creates neither customer nor project', async () => {
    await reachReview();
    await userEvent.clear(screen.getByTestId('project-site-city-input'));
    await userEvent.click(screen.getByTestId('extract-save'));

    expect(await screen.findByTestId('extract-project-site-address-error')).toHaveTextContent(
      STRINGS.projects.siteAddressPartial,
    );
    expect(customerCreateMock).not.toHaveBeenCalled();
    expect(projectCreateMock).not.toHaveBeenCalled();
  });
});

describe('EmailExtractModal — project number', () => {
  async function reachReview(): Promise<HTMLInputElement> {
    extractMock.mockResolvedValue(
      ok({
        customer: {
          name: 'Neue Firma',
          phone: null,
          email: null,
          street: null,
          zip: null,
          city: null,
        },
        project: { title: 'Dachsanierung', siteAddress: null },
      }),
    );
    render(<EmailExtractModal onClose={() => {}} />);
    await userEvent.type(screen.getByTestId('extract-email-input'), 'Some email body.');
    await userEvent.click(screen.getByTestId('extract-submit'));
    return (await screen.findByTestId('extract-project-number')) as HTMLInputElement;
  }

  it('saves the generated number it shows while the field is left empty (#1017)', async () => {
    customerCreateMock.mockResolvedValue(ok({ id: 'cust-1', name: 'Neue Firma' } as Customer));
    projectCreateMock.mockResolvedValue(ok({ id: 'proj-1' } as Project));
    const input = await reachReview();
    const shown = input.placeholder;
    expect(shown).toMatch(/^\d{4}-\d{3}$/);

    // Re-renders must not change the number shown.
    await userEvent.type(screen.getByTestId('extract-project-title'), ' Nord');
    expect(input.placeholder).toBe(shown);

    await userEvent.click(screen.getByTestId('extract-save'));

    await waitFor(() => expect(projectCreateMock).toHaveBeenCalledTimes(1));
    const [body] = projectCreateMock.mock.calls[0] as unknown as [{ number: string }];
    expect(body.number).toBe(shown);
  });
});

describe('AC-735: EmailExtractModal — save paths', () => {
  const extraction = (title: string | null) =>
    ok({
      customer: {
        name: 'Neue Firma',
        phone: null,
        email: null,
        street: null,
        zip: null,
        city: null,
      },
      project: { title, siteAddress: null },
    });

  async function extract(onClose: () => void): Promise<void> {
    render(<EmailExtractModal onClose={onClose} />);
    await userEvent.type(screen.getByTestId('extract-email-input'), 'Some email body.');
    await userEvent.click(screen.getByTestId('extract-submit'));
    await screen.findByTestId('extract-save');
  }

  it('creates the new customer, then a project for it', async () => {
    extractMock.mockResolvedValue(extraction('Dachsanierung'));
    customerCreateMock.mockResolvedValue(ok({ id: 'cust-new', name: 'Neue Firma' } as Customer));
    projectCreateMock.mockResolvedValue(ok({ id: 'proj-1' } as Project));
    const onClose = vi.fn();
    await extract(onClose);

    await userEvent.click(screen.getByTestId('extract-save'));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(customerCreateMock).toHaveBeenCalledTimes(1);
    expect(customerCreateMock.mock.calls[0] as unknown).toEqual([
      expect.objectContaining({ name: 'Neue Firma' }),
    ]);
    expect(projectCreateMock).toHaveBeenCalledTimes(1);
    expect(projectCreateMock.mock.calls[0] as unknown).toEqual([
      expect.objectContaining({ title: 'Dachsanierung', customerId: 'cust-new' }),
    ]);
  });

  it('creates no customer when an existing one is selected, and the project for it', async () => {
    extractMock.mockResolvedValue(extraction('Dachsanierung'));
    customerListMock.mockResolvedValue(
      ok({ customers: [{ id: 'cust-old', name: 'Neue Firma GmbH' } as Customer], total: 1 }),
    );
    projectCreateMock.mockResolvedValue(ok({ id: 'proj-1' } as Project));
    const onClose = vi.fn();
    await extract(onClose);

    // The search runs on the extracted name; pick its match.
    await waitFor(() => expect(customerListMock).toHaveBeenCalled());
    await userEvent.click(screen.getByTestId('extract-customer-search'));
    await userEvent.click(await screen.findByText('Neue Firma GmbH'));
    await userEvent.click(screen.getByTestId('extract-save'));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(customerCreateMock).not.toHaveBeenCalled();
    expect(projectCreateMock).toHaveBeenCalledTimes(1);
    expect(projectCreateMock.mock.calls[0] as unknown).toEqual([
      expect.objectContaining({ title: 'Dachsanierung', customerId: 'cust-old' }),
    ]);
  });

  it('creates the customer and no project when no title is given', async () => {
    extractMock.mockResolvedValue(extraction(null));
    customerCreateMock.mockResolvedValue(ok({ id: 'cust-new', name: 'Neue Firma' } as Customer));
    const onClose = vi.fn();
    await extract(onClose);
    expect(screen.getByTestId('extract-project-title')).toHaveValue('');

    await userEvent.click(screen.getByTestId('extract-save'));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(customerCreateMock).toHaveBeenCalledTimes(1);
    expect(projectCreateMock).not.toHaveBeenCalled();
  });
});

describe('EmailExtractModal — an existing customer', () => {
  const STORED = { id: 'cust-old', name: 'Neue Firma' } as Customer;

  /** Extracts an email from the stored customer; `title` is the project's. */
  async function reachReview(title: string | null): Promise<() => void> {
    extractMock.mockResolvedValue(
      ok({
        customer: {
          name: 'NEUE Firma',
          phone: null,
          email: null,
          street: null,
          zip: null,
          city: null,
        },
        project: { title, siteAddress: null },
      }),
    );
    customerListMock.mockResolvedValue(ok({ customers: [STORED], total: 1 }));
    customerCreateMock.mockResolvedValue(ok({ id: 'cust-new', name: 'NEUE Firma' } as Customer));
    projectCreateMock.mockResolvedValue(ok({ id: 'proj-1' } as Project));
    const onClose = vi.fn();
    render(<EmailExtractModal onClose={onClose} />);
    await userEvent.type(screen.getByTestId('extract-email-input'), 'Anfrage per E-Mail.');
    await userEvent.click(screen.getByTestId('extract-submit'));
    await screen.findByTestId('extract-save');
    return onClose;
  }

  async function selectStored(): Promise<void> {
    await waitFor(() => expect(customerListMock).toHaveBeenCalled());
    await userEvent.click(screen.getByTestId('extract-customer-search'));
    await userEvent.click(await screen.findByText(STORED.name));
  }

  it('AC-865: asks before creating a second customer of the same name', async () => {
    const onClose = await reachReview('Dachsanierung');

    await userEvent.click(screen.getByTestId('extract-save'));
    await waitFor(() => expect(useConfirmStore.getState().isOpen).toBe(true));
    expect(useConfirmStore.getState().message).toBe(
      STRINGS.customers.duplicateNameConfirm('NEUE Firma'),
    );
    await act(async () => useConfirmStore.getState().resolve(false));
    expect(customerCreateMock).not.toHaveBeenCalled();
    expect(projectCreateMock).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    await userEvent.click(screen.getByTestId('extract-save'));
    await waitFor(() => expect(useConfirmStore.getState().isOpen).toBe(true));
    await act(async () => useConfirmStore.getState().resolve(true));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(customerCreateMock).toHaveBeenCalledTimes(1);
  });

  it('AC-865: creates nothing and shows the error when the stored names cannot be read', async () => {
    await reachReview('Dachsanierung');
    customerListMock.mockResolvedValue({
      ok: false,
      error: { code: 'NETWORK_ERROR', message: 'Netzwerkfehler' },
      category: 'network',
      sessionExpired: false,
    });

    await userEvent.click(screen.getByTestId('extract-save'));

    expect(await screen.findByText('Netzwerkfehler')).toBeInTheDocument();
    expect(customerCreateMock).not.toHaveBeenCalled();
    expect(projectCreateMock).not.toHaveBeenCalled();
  });

  it('AC-866: a selected customer without a title keeps the form open and names the title', async () => {
    const onClose = await reachReview(null);
    await selectStored();

    await userEvent.click(screen.getByTestId('extract-save'));

    expect(await screen.findByText(STRINGS.projects.titleRequired)).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });
});

it('AC-866: a new customer with a Baustelle but no title: stores nothing and names the title', async () => {
  extractMock.mockResolvedValue(
    ok({
      customer: {
        name: 'Neue Firma',
        phone: null,
        email: null,
        street: null,
        zip: null,
        city: null,
      },
      project: {
        title: null,
        siteAddress: { street: 'Goethestr. 18', zip: '51103', city: 'Köln' },
      },
    }),
  );
  const onClose = vi.fn();
  render(<EmailExtractModal onClose={onClose} />);
  await userEvent.type(screen.getByTestId('extract-email-input'), 'Anfrage per E-Mail.');
  await userEvent.click(screen.getByTestId('extract-submit'));
  await userEvent.click(await screen.findByTestId('extract-save'));

  expect(await screen.findByText(STRINGS.projects.titleRequired)).toBeInTheDocument();
  expect(customerCreateMock).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
});

it('AC-736: EmailExtractModal — after a failed project the stored customer can be kept without one', async () => {
  extractMock.mockResolvedValue(
    ok({
      customer: {
        name: 'Neue Firma',
        phone: null,
        email: null,
        street: null,
        zip: null,
        city: null,
      },
      project: { title: 'Dachsanierung', siteAddress: null },
    }),
  );
  customerCreateMock.mockImplementation(async (...args: unknown[]) =>
    ok({ id: (args[0] as { id: string }).id, name: 'Neue Firma' } as Customer),
  );
  projectCreateMock.mockResolvedValue({
    ok: false,
    error: { code: 'SERVER_ERROR', message: 'Fehlgeschlagen' },
    category: 'server_error',
    sessionExpired: false,
  });
  const onClose = vi.fn();
  render(<EmailExtractModal onClose={onClose} />);
  await userEvent.type(screen.getByTestId('extract-email-input'), 'Anfrage per E-Mail.');
  await userEvent.click(screen.getByTestId('extract-submit'));
  await userEvent.click(await screen.findByTestId('extract-save'));
  await screen.findByText('Fehlgeschlagen');

  await userEvent.clear(screen.getByTestId('extract-project-title'));
  await userEvent.click(screen.getByTestId('extract-save'));

  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(customerCreateMock).toHaveBeenCalledTimes(1);
});

it('#1496: EmailExtractModal — a retry does not take the customer its lost first try created for another one', async () => {
  extractMock.mockResolvedValue(
    ok({
      customer: {
        name: 'Neue Firma',
        phone: null,
        email: null,
        street: null,
        zip: null,
        city: null,
      },
      project: { title: null, siteAddress: null },
    }),
  );
  // The server stores the customer, but its first answer is lost.
  customerCreateMock.mockImplementationOnce(async (...args: unknown[]) => {
    const { id } = args[0] as { id: string };
    customerListMock.mockResolvedValue(
      ok({ customers: [{ id, name: 'Neue Firma' } as Customer], total: 1 }),
    );
    return {
      ok: false,
      error: { code: 'NETWORK_ERROR', message: 'Netzwerkfehler' },
      category: 'network',
      sessionExpired: false,
    };
  });
  customerCreateMock.mockResolvedValueOnce(ok({ id: 'cust-1', name: 'Neue Firma' } as Customer));
  const onClose = vi.fn();
  render(<EmailExtractModal onClose={onClose} />);
  await userEvent.type(screen.getByTestId('extract-email-input'), 'Anfrage per E-Mail.');
  await userEvent.click(screen.getByTestId('extract-submit'));
  await userEvent.click(await screen.findByTestId('extract-save'));
  await screen.findByText('Netzwerkfehler');

  await userEvent.click(screen.getByTestId('extract-save'));

  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(useConfirmStore.getState().isOpen).toBe(false);
});

it.each([
  [
    'the cancel button',
    () => userEvent.click(screen.getByRole('button', { name: STRINGS.ui.cancel })),
  ],
  ['Escape', () => userEvent.keyboard('{Escape}')],
])(
  'AC-856: EmailExtractModal — %s closes the dialog while the extraction runs',
  async (_, close) => {
    extractMock.mockReturnValue(deferred<ExtractResult>().promise);
    const onClose = vi.fn();
    render(<EmailExtractModal onClose={onClose} />);
    await userEvent.type(screen.getByTestId('extract-email-input'), 'Anfrage per E-Mail.');
    await userEvent.click(screen.getByTestId('extract-submit'));
    expect(screen.getByTestId('extract-submit')).toBeDisabled();
    expect(screen.getByTestId('extract-email-input')).toBeDisabled();

    await close();

    expect(onClose).toHaveBeenCalledTimes(1);
  },
);

describe('#1357: EmailExtractModal — customer match', () => {
  it('a late response for replaced text does not replace the offered customers', async () => {
    extractMock.mockResolvedValue(
      ok({
        customer: { name: null, phone: null, email: null, street: null, zip: null, city: null },
        project: { title: null, siteAddress: null },
      }),
    );
    const found = (name: string) => ok({ customers: [{ id: name, name } as Customer], total: 1 });
    const older = deferred<ReturnType<typeof found>>();
    customerListMock.mockImplementation(({ search }: { search: string }) =>
      search === 'Kramer' ? older.promise : Promise.resolve(found('Weber Immobilien')),
    );

    render(<EmailExtractModal onClose={() => {}} />);
    await userEvent.type(screen.getByTestId('extract-email-input'), 'Some email body.');
    await userEvent.click(screen.getByTestId('extract-submit'));
    const search = await screen.findByTestId('extract-customer-search');

    await userEvent.type(search, 'Kramer');
    await waitFor(() =>
      expect(customerListMock).toHaveBeenCalledWith(expect.objectContaining({ search: 'Kramer' })),
    );
    await userEvent.clear(search);
    await userEvent.type(search, 'Weber');
    await screen.findByText('Weber Immobilien');
    await act(async () => older.resolve(found('Autohaus Kramer')));

    expect(screen.getByText('Weber Immobilien')).toBeInTheDocument();
    expect(screen.queryByText('Autohaus Kramer')).not.toBeInTheDocument();
  });
});

describe('#1456: EmailExtractModal — customer search', () => {
  it('Enter does not save', async () => {
    extractMock.mockResolvedValue(
      ok({
        customer: {
          name: 'Neue Firma',
          phone: null,
          email: null,
          street: null,
          zip: null,
          city: null,
        },
        project: { title: null, siteAddress: null },
      }),
    );
    render(<EmailExtractModal onClose={() => {}} />);
    await userEvent.type(screen.getByTestId('extract-email-input'), 'Some email body.');
    await userEvent.click(screen.getByTestId('extract-submit'));

    await userEvent.type(await screen.findByTestId('extract-customer-search'), '{Enter}');

    expect(customerCreateMock).not.toHaveBeenCalled();
  });
});

describe('AC-856, #1457: EmailExtractModal — open customer list', () => {
  it('Escape closes the list and keeps the form with its input', async () => {
    extractMock.mockResolvedValue(
      ok({
        customer: { name: null, phone: null, email: null, street: null, zip: null, city: null },
        project: { title: null, siteAddress: null },
      }),
    );
    customerListMock.mockResolvedValue(
      ok({ customers: [{ id: 'c-1', name: 'Weber Immobilien' } as Customer], total: 1 }),
    );
    const onClose = vi.fn();
    render(<EmailExtractModal onClose={onClose} />);
    await userEvent.type(screen.getByTestId('extract-email-input'), 'Some email body.');
    await userEvent.click(screen.getByTestId('extract-submit'));
    const search = await screen.findByTestId('extract-customer-search');
    await userEvent.type(search, 'Weber');
    await screen.findByText('Weber Immobilien');

    await userEvent.keyboard('{Escape}');

    expect(screen.queryByText('Weber Immobilien')).not.toBeInTheDocument();
    expect(search).toHaveValue('Weber');
    expect(onClose).not.toHaveBeenCalled();
  });
});
