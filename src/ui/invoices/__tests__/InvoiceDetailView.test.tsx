/**
 * InvoiceDetailView — `/rechnungen/:id` per-invoice viewer (ui/invoices.md §8.16.3).
 *
 * Pins:
 *   - Issued + cancelled rows render the snapshot fields (number, dates,
 *     issuer/recipient/lines/totals) and the PDF download action.
 *   - The PDF download label flips to "ZUGFeRD herunterladen" when
 *     `profile === 'zugferd-en16931'`.
 *   - Storno row renders the `Original anzeigen` link to its
 *     `cancellationOf`.
 *   - Cancelled and storno rows render no Stornieren button.
 *   - A draft id redirects to `/projects/:projectId`.
 *   - A live refresh keeps an open Storno confirmation with its reason (AC-720).
 *   - The Storno confirmation is locked while its cancel is in flight (AC-757).
 *   - A failed first load shows its error and the back-to-list link (#1158).
 *   - An Abschlagsrechnung is named as one (AC-947); a final invoice shows
 *     its deductions.
 *
 * Network surface is mocked at the API-client boundary; the
 * detail-store + per-project-cancel store run against the mocked
 * `invoicesApi`.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useTimezone } from '@/test/timezone';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router';
import type { ApiResult, InvoiceCancelResult } from '@/api/client';
import type { Invoice } from '@/domain/invoice';
import { STRINGS } from '@/config/strings';
import { deferred, expectDialogLocked } from '@/test/dialogInFlight';

type InvoiceResult = ApiResult<Invoice>;

const getByIdMock = vi.fn<(id: string) => Promise<InvoiceResult>>();
const listMock = vi.fn();

vi.mock('@/api/client', async (importActual) => {
  const actual = (await importActual()) as Record<string, unknown>;
  return {
    ...actual,
    invoicesApi: {
      list: (...args: unknown[]) => listMock(...args),
      listByProject: vi.fn().mockResolvedValue({ ok: true, data: { data: [], total: 0 } }),
      getById: (...args: unknown[]) => getByIdMock(...(args as [string])),
      createDraft: vi.fn(),
      updateDraft: vi.fn(),
      deleteDraft: vi.fn(),
      issue: vi.fn(),
      cancel: vi.fn(),
      pdfUrl: (id: string) => `/api/invoices/${id}/pdf`,
    },
  };
});

const { InvoiceDetailView } = await import('@/ui/invoices/InvoiceDetailView');
const { invoicesApi } = await import('@/api/client');
const { useAuthStore } = await import('@/state/authStore');
const { useInvoiceDetailStore } = await import('@/state/invoiceDetailStore');

function setAuthUser(roles: string[]): void {
  useAuthStore.setState({
    authUser: {
      id: 'u-1',
      username: 'tester',
      displayName: 'Test',
      roles,
      email: null,
      themePreference: 'system',
      pushMuted: false,
    },
    authError: null,
    sessionChecked: true,
  });
}

function makeInvoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: 'inv-1',
    number: 'RE-2026-0001',
    status: 'issued',
    projectId: 'proj-1',
    cancellationOf: null,
    type: 'final',
    deductions: [],
    issuer: {
      companyName: 'Test GmbH',
      address: { street: 'Hauptstr. 1', zip: '10115', city: 'Berlin' },
      taxId: '12/345/67890',
      ustId: 'DE123456789',
      iban: null,
      footerText: null,
    },
    recipient: {
      name: 'Kunde GmbH',
      address: { street: 'Gartenweg 2', zip: '10117', city: 'Berlin' },
      ustId: null,
    },
    lines: [
      {
        description: 'Anstrich Fassade',
        quantity: 1,
        unit: 'pauschal',
        unitPrice: 1500,
        lineTotal: 1500,
        taxRate: 19,
      },
    ],
    taxMode: 'standard',
    profile: 'zugferd-en16931',
    totals: {
      perRate: [{ taxRate: 19, netSubtotal: 1500, taxAmount: 285 }],
      netGrandTotal: 1500,
      taxGrandTotal: 285,
      grossGrandTotal: 1785,
    },
    issueDate: '2026-04-10',
    performanceDate: '2026-04-10',
    cancellationReason: null,
    renderedPdfBinaryDescriptorId: 'pdf-1',
    projectArchived: false,
    version: 1,
    createdAt: '2026-04-10T00:00:00Z',
    updatedAt: '2026-04-10T00:00:00Z',
    createdBy: null,
    updatedBy: null,
    ...overrides,
  };
}

beforeEach(() => {
  getByIdMock.mockReset();
  listMock.mockReset();
  listMock.mockResolvedValue({ ok: true, data: { data: [], total: 0 } });
  useAuthStore.setState({ authUser: null, authError: null, sessionChecked: true });
  useInvoiceDetailStore.setState({ byId: {}, siblingsById: {}, statusById: {}, errorById: {} });
});

function renderAt(path: string): void {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/rechnungen/:id" element={<InvoiceDetailView />} />
        <Route path="/projects/:id" element={<div data-testid="stub-project-page" />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('InvoiceDetailView — issued row', () => {
  it('renders the snapshot fields and the PDF download action', async () => {
    setAuthUser(['owner']);
    getByIdMock.mockResolvedValue({ ok: true, data: makeInvoice() });
    renderAt('/rechnungen/inv-1');

    await screen.findByTestId('invoice-detail-view');

    expect(screen.getByTestId('invoice-detail-number')).toHaveTextContent('RE-2026-0001');
    expect(screen.getByTestId('invoice-detail-status')).toHaveTextContent('Ausgestellt');
    expect(screen.getByTestId('invoice-detail-issuer-name')).toHaveTextContent('Test GmbH');
    expect(screen.getByTestId('invoice-detail-recipient-name')).toHaveTextContent('Kunde GmbH');
    expect(screen.getByTestId('invoice-detail-lines')).toHaveTextContent('Anstrich Fassade');
    expect(screen.getByTestId('invoice-detail-totals')).toHaveTextContent('1.785,00');
  });

  it('shows a quantity in German notation (#1153)', async () => {
    setAuthUser(['owner']);
    const [line] = makeInvoice().lines;
    getByIdMock.mockResolvedValue({
      ok: true,
      data: makeInvoice({ lines: [{ ...line!, quantity: 1.125 }] }),
    });
    renderAt('/rechnungen/inv-1');

    const lines = await screen.findByTestId('invoice-detail-lines');
    expect(within(lines).getByRole('cell', { name: '1,125' })).toBeVisible();
  });

  it('labels the PDF action "ZUGFeRD herunterladen" for the zugferd profile', async () => {
    setAuthUser(['owner']);
    getByIdMock.mockResolvedValue({ ok: true, data: makeInvoice({ profile: 'zugferd-en16931' }) });
    renderAt('/rechnungen/inv-1');

    const action = await screen.findByTestId('invoice-detail-download-pdf');
    expect(action).toHaveTextContent('ZUGFeRD herunterladen');
  });
});

describe('InvoiceDetailView — cancelled original', () => {
  it('renders cancelled status and hides the Stornieren button', async () => {
    setAuthUser(['owner']);
    getByIdMock.mockResolvedValue({
      ok: true,
      data: makeInvoice({ status: 'cancelled', cancellationReason: 'Tippfehler' }),
    });
    renderAt('/rechnungen/inv-1');

    await screen.findByTestId('invoice-detail-view');
    expect(screen.getByTestId('invoice-detail-status')).toHaveTextContent('Storniert');
    expect(screen.getByTestId('invoice-detail-cancellation-reason')).toHaveTextContent(
      'Tippfehler',
    );
    expect(screen.queryByTestId('invoice-detail-cancel-button')).toBeNull();
  });

  it('renders the storno-siblings list (§8.16.3 Links — original links to its Storno)', async () => {
    setAuthUser(['owner']);
    const storno = makeInvoice({
      id: 'storno-1',
      number: 'ST-2026-0001',
      status: 'issued',
      cancellationOf: 'inv-1',
    });
    getByIdMock.mockResolvedValue({
      ok: true,
      data: makeInvoice({ status: 'cancelled', cancellationReason: 'Tippfehler' }),
    });
    listMock.mockResolvedValue({ ok: true, data: { data: [storno], total: 1 } });
    renderAt('/rechnungen/inv-1');

    await screen.findByTestId('invoice-detail-view');
    await waitFor(() => {
      expect(screen.getByTestId('invoice-detail-storno-siblings')).toHaveTextContent(
        'ST-2026-0001',
      );
    });
  });
});

describe('InvoiceDetailView — Storno row', () => {
  it('renders the "Original anzeigen" link to its cancellationOf and a Storno label', async () => {
    setAuthUser(['owner']);
    getByIdMock.mockResolvedValue({
      ok: true,
      data: makeInvoice({
        id: 'storno-1',
        number: 'ST-2026-0001',
        status: 'issued',
        cancellationOf: 'inv-orig',
      }),
    });
    renderAt('/rechnungen/storno-1');

    await screen.findByTestId('invoice-detail-view');
    expect(screen.getByTestId('invoice-detail-status')).toHaveTextContent('Storno');
    const link = screen.getByTestId('invoice-detail-view-original');
    expect(link).toHaveAttribute('href', '/rechnungen/inv-orig');
  });

  it('does NOT expose the Stornieren button (cancelling a Storno is not a thing)', async () => {
    setAuthUser(['owner']);
    getByIdMock.mockResolvedValue({
      ok: true,
      data: makeInvoice({
        id: 'storno-1',
        number: 'ST-2026-0001',
        status: 'issued',
        cancellationOf: 'inv-orig',
      }),
    });
    renderAt('/rechnungen/storno-1');

    await screen.findByTestId('invoice-detail-view');
    expect(screen.queryByTestId('invoice-detail-cancel-button')).toBeNull();
  });
});

describe('InvoiceDetailView — Abschlagsrechnungen', () => {
  async function viewOf(overrides: Partial<Invoice>): Promise<HTMLElement> {
    setAuthUser(['owner']);
    getByIdMock.mockResolvedValue({ ok: true, data: makeInvoice(overrides) });
    renderAt('/rechnungen/inv-1');
    return screen.findByTestId('invoice-detail-view');
  }

  it.each([
    ['an Abschlagsrechnung', { type: 'abschlag' }, true],
    ['its Storno', { type: 'abschlag', number: 'ST-2026-0001', cancellationOf: 'inv-orig' }, true],
    ['a final invoice', { type: 'final' }, false],
  ] as const)('AC-947: %s', async (_name, fields, named) => {
    const view = await viewOf(fields);
    expect(view.textContent!.includes('Abschlagsrechnung')).toBe(named);
  });

  it('shows the deductions other than 0 (ui/invoices.md §8.16.3)', async () => {
    const deduction = (number: string, received: number, net: number) => ({
      invoiceId: number,
      number,
      issueDate: '2026-03-02',
      cancelled: false,
      received,
      perRate: [{ taxRate: 19, net }],
    });
    const view = await viewOf({
      deductions: [deduction('RE-2026-0007', 900, 756.3), deduction('RE-2026-0008', 0, 0)],
    });
    expect(view).toHaveTextContent('RE-2026-0007');
    expect(view).toHaveTextContent('756,30');
    expect(view).not.toHaveTextContent('RE-2026-0008');
  });

  // It never moved the project. A final invoice's warning: `e2e/invoices.spec.ts`.
  it('its Storno confirmation does not speak of the project state (ui/invoices.md §8.16.3)', async () => {
    await viewOf({ type: 'abschlag' });
    await userEvent.click(screen.getByTestId('invoice-detail-cancel-button'));
    const dialog = screen.getByTestId('invoice-cancel-dialog');
    expect(dialog).toHaveTextContent('Beide Rechnungen bleiben dauerhaft erhalten.');
    expect(dialog).not.toHaveTextContent('Projektstatus');
  });
});

describe('InvoiceDetailView — draft deep-link', () => {
  it('redirects a draft id to its project (§8.16.3 — drafts out of scope)', async () => {
    setAuthUser(['owner']);
    getByIdMock.mockResolvedValue({
      ok: true,
      data: makeInvoice({ status: 'draft', number: null }),
    });
    renderAt('/rechnungen/inv-1');

    await waitFor(() => {
      expect(screen.getByTestId('stub-project-page')).toBeInTheDocument();
    });
  });
});

describe('InvoiceDetailView — not-found surface', () => {
  it('renders a "not found" message when the API returns NOT_FOUND', async () => {
    setAuthUser(['owner']);
    getByIdMock.mockResolvedValue({
      ok: false,
      error: { code: 'NOT_FOUND', message: 'gone' },
      category: 'not_found',
      sessionExpired: false,
    });
    renderAt('/rechnungen/missing-id');

    await waitFor(() => {
      expect(screen.getByTestId('invoice-detail-not-found')).toBeInTheDocument();
    });
  });
});

describe('InvoiceDetailView — failed first load (#1158)', () => {
  it('shows the error with the back-to-list link instead of the loading shell', async () => {
    setAuthUser(['owner']);
    getByIdMock.mockResolvedValue({
      ok: false,
      error: { code: 'NETWORK_ERROR', message: STRINGS.errors.networkError },
      category: 'network',
      sessionExpired: false,
    });
    renderAt('/rechnungen/inv-1');

    expect(await screen.findByTestId('invoice-detail-error')).toHaveTextContent(
      STRINGS.errors.networkError,
    );
    expect(screen.getByRole('link', { name: STRINGS.invoices.detailBackToList })).toHaveAttribute(
      'href',
      '/rechnungen',
    );
    expect(screen.queryByTestId('invoice-detail-loading')).not.toBeInTheDocument();
  });
});

describe('InvoiceDetailView — dates', () => {
  // Invoice dates are calendar dates; east of Berlin a zone conversion
  // would show them a day early.
  useTimezone('Asia/Tokyo');

  it('renders issue and performance date as stored east of Berlin', async () => {
    setAuthUser(['owner']);
    getByIdMock.mockResolvedValue({
      ok: true,
      data: makeInvoice({ issueDate: '2026-04-10', performanceDate: '2026-03-31' }),
    });
    renderAt('/rechnungen/inv-1');

    const view = await screen.findByTestId('invoice-detail-view');
    expect(view).toHaveTextContent('10.04.2026');
    expect(view).toHaveTextContent('31.03.2026');
  });
});

describe('InvoiceDetailView — live refresh (AC-720)', () => {
  it('keeps an open Storno confirmation and its reason while a refresh is in flight and after', async () => {
    setAuthUser(['owner']);
    getByIdMock.mockResolvedValue({ ok: true, data: makeInvoice() });
    renderAt('/rechnungen/inv-1');
    await userEvent.click(await screen.findByTestId('invoice-detail-cancel-button'));
    await userEvent.type(screen.getByRole('textbox'), 'Falscher Empfänger');

    let answer: (result: InvoiceResult) => void = () => undefined;
    getByIdMock.mockReturnValueOnce(new Promise<InvoiceResult>((resolve) => (answer = resolve)));
    act(() => void useInvoiceDetailStore.getState().refreshAll());

    expect(screen.getByTestId('invoice-cancel-dialog')).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveValue('Falscher Empfänger');

    await act(async () => answer({ ok: true, data: makeInvoice({ version: 2 }) }));
    expect(screen.getByTestId('invoice-cancel-dialog')).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveValue('Falscher Empfänger');
  });
});

// The server accepts a Storno without a reason, so a lost one goes unnoticed.
it('AC-703: InvoiceDetailView — the Storno sends the typed reason and then shows', async () => {
  const issued = makeInvoice();
  vi.mocked(invoicesApi.cancel).mockReset();
  vi.mocked(invoicesApi.cancel).mockResolvedValue({
    ok: true,
    data: { original: issued, storno: issued },
  });
  setAuthUser(['owner']);
  getByIdMock.mockResolvedValue({ ok: true, data: issued });
  renderAt('/rechnungen/inv-1');
  await userEvent.click(await screen.findByTestId('invoice-detail-cancel-button'));
  await userEvent.type(screen.getByTestId('invoice-cancel-reason-input'), 'Falscher Betrag');
  getByIdMock.mockResolvedValue({ ok: true, data: makeInvoice({ status: 'cancelled' }) });
  await userEvent.click(screen.getByTestId('invoice-cancel-confirm'));
  expect(invoicesApi.cancel).toHaveBeenCalledExactlyOnceWith('inv-1', 'Falscher Betrag');
  await waitFor(() =>
    expect(screen.getByTestId('invoice-detail-status')).toHaveTextContent(
      STRINGS.invoices.statusCancelled,
    ),
  );
});

describe('AC-757: InvoiceDetailView — the Storno confirmation is locked while its cancel is in flight', () => {
  it('locks the cancel dialog', async () => {
    const cancel = deferred<ApiResult<InvoiceCancelResult>>();
    vi.mocked(invoicesApi.cancel).mockReset();
    vi.mocked(invoicesApi.cancel).mockReturnValue(cancel.promise);
    setAuthUser(['owner']);
    const issued = makeInvoice();
    getByIdMock.mockResolvedValue({ ok: true, data: issued });
    renderAt('/rechnungen/inv-1');
    await userEvent.click(await screen.findByTestId('invoice-detail-cancel-button'));
    await userEvent.type(screen.getByTestId('invoice-cancel-reason-input'), 'Falscher Betrag');
    await userEvent.click(screen.getByTestId('invoice-cancel-confirm'));
    await waitFor(() => expect(invoicesApi.cancel).toHaveBeenCalledTimes(1));

    await expectDialogLocked(screen.getByTestId('invoice-cancel-dialog'));

    await act(async () => cancel.resolve({ ok: true, data: { original: issued, storno: issued } }));
  });
});
