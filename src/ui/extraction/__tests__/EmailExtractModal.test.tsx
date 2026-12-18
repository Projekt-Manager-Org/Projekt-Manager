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
 * #1357: the customer match offers only customers found for the current text.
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
        project: { title: 'Dachsanierung', description: null, siteAddress: null },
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
        project: { title: 'Dachsanierung', description: null, siteAddress: null },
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
        project: { title: 'Dachsanierung', description: null, siteAddress: null },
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
        project: { title: 'Dachsanierung', description: null, siteAddress: null },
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
        project: { title: 'Dachsanierung', description: null, siteAddress: null },
      }),
    );
    render(<EmailExtractModal onClose={() => {}} />);
    await userEvent.type(screen.getByTestId('extract-email-input'), 'Some email body.');
    await userEvent.click(screen.getByTestId('extract-submit'));
    return (await screen.findByTestId('extract-project-number')) as HTMLInputElement;
  }

  /** The project list answers with one project holding `number`. */
  function numberIsTaken(number: string): void {
    projectListMock.mockResolvedValue(ok({ data: [{ id: 'p-x', number } as Project], total: 1 }));
  }

  it('saves the generated number it shows while the field is left empty', async () => {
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

  it('AC-478: shows the generated number as taken when the review form opens', async () => {
    projectListMock.mockImplementation(async (params: { search: string }) =>
      ok({ data: [{ id: 'p-x', number: params.search } as Project], total: 1 }),
    );

    const input = await reachReview();

    expect(await screen.findByTestId('project-number-taken')).toHaveTextContent(input.placeholder);
    expect(projectListMock).toHaveBeenCalledWith(
      expect.objectContaining({ search: input.placeholder, includeArchived: true }),
    );
  });

  it('AC-478: shows no verdict when the check on opening fails', async () => {
    projectListMock.mockResolvedValue({
      ok: false,
      error: { code: 'SERVER_ERROR', message: 'Fehlgeschlagen' },
      category: 'server_error',
      sessionExpired: false,
    });

    const input = await reachReview();

    await waitFor(() =>
      expect(projectListMock).toHaveBeenCalledWith(
        expect.objectContaining({ search: input.placeholder }),
      ),
    );
    // Let the failed check settle before asserting the absence.
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByTestId('project-number-available')).not.toBeInTheDocument();
    expect(screen.queryByTestId('project-number-taken')).not.toBeInTheDocument();
  });

  it('AC-478: shows a typed number as taken when the user leaves the number field', async () => {
    const input = await reachReview();
    expect(await screen.findByTestId('project-number-available')).toBeInTheDocument();
    numberIsTaken('2024-007');

    await userEvent.clear(input);
    await userEvent.type(input, '2024-007');
    await userEvent.tab();

    expect(await screen.findByTestId('project-number-taken')).toHaveTextContent('2024-007');
  });

  it('AC-479: clears the verdict when the user edits the number', async () => {
    const input = await reachReview();
    expect(await screen.findByTestId('project-number-available')).toBeInTheDocument();

    await userEvent.type(input, '2');

    expect(screen.queryByTestId('project-number-available')).not.toBeInTheDocument();
    expect(screen.queryByTestId('project-number-taken')).not.toBeInTheDocument();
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
      project: { title, description: null, siteAddress: null },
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

describe('#1357: EmailExtractModal — customer match', () => {
  it('a late response for replaced text does not replace the offered customers', async () => {
    extractMock.mockResolvedValue(
      ok({
        customer: { name: null, phone: null, email: null, street: null, zip: null, city: null },
        project: { title: null, description: null, siteAddress: null },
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
