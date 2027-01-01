/**
 * AC-836: `Weitere laden` reaches the invoices beyond the first page.
 * #1622: the export button's number and the indentation of a Storno
 * (ui/invoices.md §8.16.1).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { companyProfileApi, invoicesApi } from '@/api/client';
import type { Invoice } from '@/domain/invoice';
import { useAuthStore } from '@/state/authStore';
import { useInvoiceListStore } from '@/state/invoiceListStore';
import { InvoiceListView } from '@/ui/invoices/InvoiceListView';

function makeInvoice(n: number, status: Invoice['status'] = 'issued'): Invoice {
  return {
    id: `inv-${n}`,
    number: `RE-2026-${n}`,
    status,
    projectId: 'proj-1',
    cancellationOf: null,
    type: 'final',
    deductions: [],
    issuer: { companyName: '', address: { street: '', zip: '', city: '' }, taxId: '' },
    recipient: { name: 'Kunde GmbH', address: null, ustId: null },
    lines: [],
    taxMode: 'standard',
    profile: 'zugferd-en16931',
    totals: { perRate: [], netGrandTotal: 0, taxGrandTotal: 0, grossGrandTotal: 0 },
    issueDate: '2026-04-10',
    performanceDate: null,
    cancellationReason: null,
    renderedPdfBinaryDescriptorId: null,
    projectArchived: false,
    version: 1,
    createdAt: '2026-04-10T00:00:00Z',
    updatedAt: '2026-04-10T00:00:00Z',
    createdBy: null,
    updatedBy: null,
  };
}

beforeEach(() => {
  useInvoiceListStore.setState(useInvoiceListStore.getInitialState());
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
  vi.spyOn(invoicesApi, 'listYears').mockResolvedValue({ ok: true, data: { years: [2026] } });
  vi.spyOn(companyProfileApi, 'get').mockReturnValue(new Promise(() => {}));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('AC-836: InvoiceListView', () => {
  it('shows every invoice the filter matches, in the order of the server, once all pages are loaded', async () => {
    const stored = Array.from({ length: 120 }, (_, n) => makeInvoice(n));
    const cancelled = Array.from({ length: 60 }, (_, n) => makeInvoice(1000 + n, 'cancelled'));
    vi.spyOn(invoicesApi, 'list').mockImplementation(
      async ({ offset = 0, limit = 50, status } = {}) => {
        const matching = status === 'issued' ? stored : [...stored, ...cancelled];
        const data = matching.slice(offset, offset + limit);
        return { ok: true, data: { data, total: matching.length } };
      },
    );
    useInvoiceListStore.getState().setFilter('status', 'issued');
    const { container } = render(
      <MemoryRouter>
        <InvoiceListView />
      </MemoryRouter>,
    );
    const shown = () =>
      Array.from(container.querySelectorAll('[data-testid^="invoice-row-"]'), (row) =>
        row.getAttribute('data-testid'),
      );
    const all = stored.map((invoice) => `invoice-row-${invoice.id}`);

    for (const count of [100, 120]) {
      await userEvent.click(await screen.findByRole('button', { name: 'Weitere laden' }));
      await waitFor(() => expect(shown()).toEqual(all.slice(0, count)));
    }
    expect(screen.queryByRole('button', { name: 'Weitere laden' })).toBeNull();
  });
});

describe('#1622: InvoiceListView misleads neither about the export nor about a Storno', () => {
  function renderList(data: Invoice[], total: number) {
    vi.spyOn(invoicesApi, 'list').mockResolvedValue({ ok: true, data: { data, total } });
    render(
      <MemoryRouter>
        <InvoiceListView />
      </MemoryRouter>,
    );
  }

  it('the export of every match names no number, that of a selection its own', async () => {
    renderList([makeInvoice(1), makeInvoice(2), makeInvoice(3, 'draft')], 120);
    const checkbox = await screen.findByRole('checkbox', { name: 'Rechnung RE-2026-1 auswählen' });
    const button = screen.getByTestId('invoice-export-button');
    expect(button).toHaveTextContent(/^Alle herunterladen$/);
    await userEvent.click(checkbox);
    expect(button).toHaveTextContent(/^1 ausgewählte herunterladen$/);
  });

  it('a Storno is indented only below its original', async () => {
    const storno = (n: number, of: number): Invoice => ({
      ...makeInvoice(n),
      number: `ST-2026-${n}`,
      cancellationOf: `inv-${of}`,
    });
    renderList(
      [makeInvoice(1), storno(11, 91), storno(12, 92), storno(13, 2), makeInvoice(2, 'cancelled')],
      5,
    );
    await screen.findByTestId('invoice-row-inv-1');
    const rows = screen
      .getAllByTestId(/^invoice-row-/)
      .map((row) => [row.dataset.testid, row.className.includes('rowStorno')]);
    expect(rows).toEqual([
      ['invoice-row-inv-1', false],
      ['invoice-row-inv-11', false],
      ['invoice-row-inv-12', false],
      ['invoice-row-inv-2', false],
      ['invoice-row-inv-13', true],
    ]);
  });
});
