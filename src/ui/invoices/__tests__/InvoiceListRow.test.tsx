/**
 * InvoiceListRow — a `/rechnungen` list row's actions (ui/invoices.md §8.16.1).
 *
 * AC-729: the `Verwerfen` confirmation keeps the draft and the version it
 * opened on through a live refresh. Enter and Space open the invoice from the
 * row, not from its checkbox or buttons. AC-947, AC-937: the row and its
 * `Verwerfen` confirmation name an Abschlagsrechnung as one.
 */

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router';
import type { Invoice } from '@/domain/invoice';
import { invoicesApi } from '@/api/client';
import { InvoiceListRow } from '@/ui/invoices/InvoiceListRow';
import { ConfirmDialog } from '@/ui/common/ConfirmDialog';
import { useAuthStore } from '@/state/authStore';
import { useInvoiceListStore } from '@/state/invoiceListStore';

function makeDraft(overrides: Partial<Invoice>): Invoice {
  return {
    id: 'inv-1',
    number: null,
    status: 'draft',
    projectId: 'proj-1',
    cancellationOf: null,
    type: 'final',
    deductions: [],
    issuer: { companyName: '', address: { street: '', zip: '', city: '' }, taxId: '' },
    recipient: {
      name: 'Kunde GmbH',
      address: { street: 'Gartenweg 2', zip: '10117', city: 'Berlin' },
      ustId: null,
    },
    lines: [],
    taxMode: 'standard',
    profile: 'zugferd-en16931',
    totals: { perRate: [], netGrandTotal: 0, taxGrandTotal: 0, grossGrandTotal: 0 },
    issueDate: null,
    performanceDate: null,
    cancellationReason: null,
    renderedPdfBinaryDescriptorId: null,
    projectArchived: false,
    version: 1,
    createdAt: '2026-04-10T00:00:00Z',
    updatedAt: '2026-04-10T00:00:00Z',
    createdBy: null,
    updatedBy: null,
    ...overrides,
  };
}

function signInOwner(): void {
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
}

describe('InvoiceListRow — AC-729: the discard confirmation acts on the version it opened on', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const line = {
    description: 'Anstrich Fassade',
    quantity: 1,
    unit: 'pauschal',
    unitPrice: 1500,
    lineTotal: 1500,
    taxRate: 19,
  };
  const opened = makeDraft({
    lines: [line],
    totals: {
      perRate: [{ taxRate: 19, netSubtotal: 1500, taxAmount: 285 }],
      netGrandTotal: 1500,
      taxGrandTotal: 285,
      grossGrandTotal: 1785,
    },
  });
  // Repriced by another session while the dialog is open.
  const repriced = makeDraft({
    version: 2,
    lines: [{ ...line, unitPrice: 2000, lineTotal: 2000 }],
    totals: {
      perRate: [{ taxRate: 19, netSubtotal: 2000, taxAmount: 380 }],
      netGrandTotal: 2000,
      taxGrandTotal: 380,
      grossGrandTotal: 2380,
    },
  });

  it('Verwerfen sends the version shown when the dialog opened', async () => {
    signInOwner();
    const discard = vi.spyOn(invoicesApi, 'deleteDraft').mockResolvedValue({
      ok: false,
      error: { code: 'VERSION_CONFLICT', message: 'Inzwischen geändert.' },
      category: 'server_error',
      sessionExpired: false,
    });
    // The conflict's refetches; their outcome is not under test.
    vi.spyOn(invoicesApi, 'listByProject').mockReturnValue(new Promise(() => {}));
    vi.spyOn(invoicesApi, 'list').mockReturnValue(new Promise(() => {}));
    function Rows() {
      return useInvoiceListStore((state) => state.invoices).map((invoice) => (
        <InvoiceListRow key={invoice.id} invoice={invoice} originalNumber={null} />
      ));
    }
    useInvoiceListStore.setState({ invoices: [opened] });
    render(
      <MemoryRouter>
        <div data-testid="row">
          <Rows />
        </div>
        <ConfirmDialog />
      </MemoryRouter>,
    );

    await userEvent.click(screen.getByTestId('invoice-draft-delete'));
    const dialog = screen.getByTestId('confirm-dialog');
    expect(dialog).toHaveTextContent(/1\.785,00/);

    // A live refresh lands behind the open dialog.
    act(() => useInvoiceListStore.setState({ invoices: [repriced] }));
    expect(screen.getByTestId('row')).toHaveTextContent(/2\.380,00/);
    expect(dialog).toHaveTextContent(/1\.785,00/);
    expect(dialog).not.toHaveTextContent(/2\.380,00/);

    await userEvent.click(screen.getByTestId('confirm-ok'));
    expect(discard).toHaveBeenCalledExactlyOnceWith('inv-1', 1);
  });
});

describe('InvoiceListRow — keyboard (#1153)', () => {
  function Path() {
    return <span data-testid="path">{useLocation().pathname}</span>;
  }
  const path = () => screen.getByTestId('path').textContent;

  function renderRow(invoice: Invoice): void {
    render(
      <MemoryRouter initialEntries={['/rechnungen']}>
        <InvoiceListRow invoice={invoice} originalNumber={null} />
        <Path />
        <ConfirmDialog />
      </MemoryRouter>,
    );
  }

  beforeEach(() => {
    signInOwner();
    useInvoiceListStore.setState({ selectedIds: new Set() });
  });

  it('Enter on the row opens the invoice', async () => {
    renderRow(makeDraft({ status: 'issued', number: 'RE-2026-0001' }));
    screen.getByTestId('invoice-row-inv-1').focus();
    await userEvent.keyboard('{Enter}');
    expect(path()).toBe('/rechnungen/inv-1');
  });

  it('Space on the checkbox selects the invoice', async () => {
    renderRow(makeDraft({ status: 'issued', number: 'RE-2026-0001' }));
    screen.getByTestId('invoice-select').focus();
    await userEvent.keyboard(' ');
    expect(useInvoiceListStore.getState().selectedIds).toEqual(new Set(['inv-1']));
    expect(path()).toBe('/rechnungen');
  });

  it('Enter on Verwerfen asks for confirmation', async () => {
    renderRow(makeDraft({}));
    screen.getByTestId('invoice-draft-delete').focus();
    await userEvent.keyboard('{Enter}');
    expect(screen.getByTestId('confirm-dialog')).toBeVisible();
    expect(path()).toBe('/rechnungen');
  });
});

describe('InvoiceListRow — Abschlagsrechnungen', () => {
  function rowOf(overrides: Partial<Invoice>): HTMLElement {
    signInOwner();
    render(
      <MemoryRouter>
        <InvoiceListRow invoice={makeDraft(overrides)} originalNumber={null} />
        <ConfirmDialog />
      </MemoryRouter>,
    );
    return screen.getByTestId('invoice-row-inv-1');
  }

  it.each([
    ['an Abschlagsrechnung', { number: 'RE-2026-0001', type: 'abschlag' }, true],
    ['its Storno', { number: 'ST-2026-0001', type: 'abschlag', cancellationOf: 'a-1' }, true],
    ['a final invoice', { number: 'RE-2026-0002', type: 'final' }, false],
  ] as const)('AC-947: %s', (_name, fields, marked) => {
    const row = rowOf({ ...fields, status: 'issued', issueDate: '2026-04-10' });
    expect(row.textContent!.includes('Abschlag')).toBe(marked);
  });

  it('AC-937: the Verwerfen confirmation names an Abschlagsrechnung as one', async () => {
    rowOf({ type: 'abschlag' });
    await userEvent.click(screen.getByTestId('invoice-draft-delete'));
    expect(screen.getByTestId('confirm-dialog')).toHaveTextContent('Abschlagsrechnung');
  });
});
