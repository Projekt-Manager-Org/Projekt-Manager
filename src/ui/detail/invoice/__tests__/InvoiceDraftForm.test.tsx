/**
 * AC-684, AC-933, AC-934, client half: the draft form opens with the stored
 * values and sends every entered one. The server reads a missing field as
 * unchanged or not chosen (`invoices-routes.test.ts`,
 * `invoices-abschlag.test.ts`), so only this test notices a lost one.
 *
 * Also what the form shows of the project's Abschlagsrechnungen
 * (ui/invoices.md §8.16.2) and refuses as a received amount (AC-936).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { invoicesApi } from '@/api/client';
import type { CompanyProfile, Invoice, InvoiceType } from '@/domain/invoice';
import { STRINGS } from '@/config/strings';
import { useCompanyProfileStore } from '@/state/companyProfileStore';
import { useInvoiceStore } from '@/state/invoiceStore';
import { InvoiceDraftForm } from '@/ui/detail/invoice/InvoiceDraftForm';

// Every value differs from the form's defaults and from the pre-fill below.
const STORED = {
  recipient: {
    name: 'Alt GmbH',
    address: { street: 'Altweg 1', zip: '10115', city: 'Berlin' },
    ustId: 'DE111111111',
  },
  lines: [
    { description: 'Spachteln', quantity: 2.5, unit: 'h', unitPrice: 45.5, taxRate: 0 },
    { description: 'Streichen', quantity: 12, unit: 'm²', unitPrice: 8.25, taxRate: 7 },
  ],
  taxMode: 'reverse_charge' as const,
  performanceDate: '2026-03-01',
  deductions: [{ invoiceId: 'a-1', cancelled: false, received: 900.5 }],
};

const DRAFT: Invoice = {
  id: 'draft-1',
  number: null,
  status: 'draft',
  projectId: 'proj-1',
  cancellationOf: null,
  type: 'final',
  issuer: { companyName: '', address: { street: '', zip: '', city: '' }, taxId: '' },
  ...STORED,
  lines: STORED.lines.map((line) => ({ ...line, lineTotal: line.quantity * line.unitPrice })),
  deductions: [
    {
      ...STORED.deductions[0]!,
      number: 'RE-2026-0001',
      issueDate: '2026-02-01',
      perRate: [{ taxRate: 0, net: 900.5 }],
    },
  ],
  profile: 'zugferd-en16931',
  totals: { perRate: [], netGrandTotal: 212.75, taxGrandTotal: 0, grossGrandTotal: 212.75 },
  issueDate: null,
  cancellationReason: null,
  renderedPdfBinaryDescriptorId: null,
  projectArchived: false,
  version: 4,
  createdAt: '2026-03-01T00:00:00Z',
  updatedAt: '2026-03-01T00:00:00Z',
  createdBy: null,
  updatedBy: null,
};

/** An issued Abschlagsrechnung over 1,000 net, 1,190 gross. */
const ABSCHLAG: Invoice = {
  ...DRAFT,
  id: 'a-1',
  number: 'RE-2026-0001',
  issueDate: '2026-02-01',
  status: 'issued',
  type: 'abschlag',
  deductions: [],
  taxMode: 'standard',
  totals: {
    perRate: [{ taxRate: 19, netSubtotal: 1000, taxAmount: 190 }],
    netGrandTotal: 1000,
    taxGrandTotal: 190,
    grossGrandTotal: 1190,
  },
};

const PROFILE: CompanyProfile = {
  id: 'profile-1',
  companyName: 'Test GmbH',
  address: { street: 'Hauptstr. 1', zip: '10115', city: 'Berlin' },
  taxId: '12/345/67890',
  ustId: 'DE123456789',
  iban: null,
  accentColor: null,
  footerText: null,
  defaultTaxMode: 'standard',
  version: 1,
  updatedAt: '2026-03-01T00:00:00Z',
  updatedBy: null,
};

function renderForm(draft: Invoice | null, type: InvoiceType = 'final') {
  render(
    <InvoiceDraftForm
      projectId="proj-1"
      type={type}
      draft={draft}
      defaultPerformanceDate="2026-06-01"
      fallbackRecipient={{
        name: 'Kunde GmbH',
        street: 'Gartenweg 2',
        zip: '10117',
        city: 'Potsdam',
        ustId: 'DE999999999',
      }}
      onClose={() => {}}
    />,
  );
}

const save = () => userEvent.click(screen.getByTestId('invoice-form-save'));
/** The project's invoices, as a live refresh leaves them in the store. */
const setInvoices = (...invoices: Invoice[]) =>
  useInvoiceStore.setState({ byProject: { 'proj-1': invoices } });
const deduction = (invoiceId: string) => screen.getByTestId(`invoice-deduction-${invoiceId}`);
const received = (invoiceId: string) =>
  within(deduction(invoiceId)).getByRole('textbox', { name: 'Erhalten (€ brutto)' });
const type = (input: HTMLElement, value: string) => fireEvent.change(input, { target: { value } });

// The other tax mode than the stored draft's.
const ENTERED = {
  recipient: {
    name: 'Neu GmbH',
    address: { street: 'Neuweg 2', zip: '20095', city: 'Hamburg' },
    ustId: 'DE222222222',
  },
  lines: [
    { description: 'Tapezieren', quantity: 3, unit: 'Rolle', unitPrice: 19.5, taxRate: 7 },
    { description: 'Anfahrt', quantity: 1.5, unit: 'h', unitPrice: 60, taxRate: 19 },
  ],
  taxMode: 'standard' as const,
  performanceDate: '2026-04-15',
  deductions: [{ invoiceId: 'a-1', cancelled: false, received: 800.25 }],
};

function enterEverything() {
  const field = (label: string) => screen.getByRole('textbox', { name: label });
  type(field(STRINGS.invoices.formRecipientName), ENTERED.recipient.name);
  type(field(STRINGS.invoices.formRecipientStreet), ENTERED.recipient.address.street);
  type(field(STRINGS.invoices.formRecipientZip), ENTERED.recipient.address.zip);
  type(field(STRINGS.invoices.formRecipientCity), ENTERED.recipient.address.city);
  type(field(STRINGS.invoices.formRecipientUstId), ENTERED.recipient.ustId);
  type(screen.getByTestId('invoice-tax-mode-select'), ENTERED.taxMode);
  type(screen.getByTestId('invoice-performance-date-input'), ENTERED.performanceDate);
  ENTERED.lines.forEach((line, i) => {
    const cell = (name: string) => screen.getByTestId(`invoice-line-${name}${i ? `-${i}` : ''}`);
    type(cell('description-input'), line.description);
    type(cell('quantity-input'), String(line.quantity).replace('.', ','));
    type(cell('unit-input'), line.unit);
    type(cell('unit-price-input'), String(line.unitPrice).replace('.', ','));
    type(cell('tax-rate-select'), String(line.taxRate));
  });
  type(received('a-1'), '800,25');
}

beforeEach(() => {
  // The company's default differs from the stored draft's mode and must not replace it.
  useCompanyProfileStore.setState({ data: PROFILE, fetch: async () => {} });
  setInvoices(ABSCHLAG);
  const ok = { ok: true as const, data: DRAFT };
  vi.spyOn(invoicesApi, 'createDraft').mockResolvedValue(ok);
  vi.spyOn(invoicesApi, 'updateDraft').mockResolvedValue(ok);
  // The refetch after a save must not empty the store under the open form.
  vi.spyOn(invoicesApi, 'listByProject').mockImplementation(async () => {
    const data = useInvoiceStore.getState().byProject['proj-1'] ?? [];
    return { ok: true, data: { data, total: data.length } };
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  useCompanyProfileStore.setState(useCompanyProfileStore.getInitialState());
});

describe('AC-684, AC-933, AC-934: InvoiceDraftForm — saves what was entered', () => {
  it('a new draft', async () => {
    renderForm(null);
    await userEvent.click(screen.getByRole('button', { name: STRINGS.invoices.formAddLine }));
    enterEverything();
    await save();
    await waitFor(() => expect(invoicesApi.createDraft).toHaveBeenCalledTimes(1));
    expect(invoicesApi.createDraft).toHaveBeenCalledWith('proj-1', {
      id: expect.any(String),
      type: 'final',
      ...ENTERED,
    });
  });

  it('a new Abschlagsrechnung, which deducts nothing', async () => {
    renderForm(null, 'abschlag');
    expect(screen.getByRole('dialog', { name: 'Neue Abschlagsrechnung' })).toBeVisible();
    expect(screen.queryByText('Erhaltene Abschläge')).toBeNull();
    type(screen.getByTestId('invoice-line-description-input'), 'Abschlag');
    type(screen.getByTestId('invoice-line-unit-price-input'), '1000');
    await save();
    await waitFor(() => expect(invoicesApi.createDraft).toHaveBeenCalledTimes(1));
    expect(vi.mocked(invoicesApi.createDraft).mock.calls[0]![1]).toMatchObject({
      type: 'abschlag',
      deductions: [],
    });
  });

  // Filled in again, the planned end would go out as a date the user left empty.
  it('an Abschlagsrechnung without an expected date keeps it empty', async () => {
    const draft: Invoice = { ...DRAFT, type: 'abschlag', deductions: [], performanceDate: null };
    renderForm(draft, 'abschlag');
    expect(screen.getByLabelText('Voraussichtliches Leistungsdatum')).toHaveValue('');
    await save();
    await waitFor(() => expect(invoicesApi.updateDraft).toHaveBeenCalledTimes(1));
    expect(vi.mocked(invoicesApi.updateDraft).mock.calls[0]![2]).toMatchObject({
      performanceDate: null,
    });
  });

  it('a changed draft', async () => {
    renderForm(DRAFT);
    enterEverything();
    await save();
    await waitFor(() => expect(invoicesApi.updateDraft).toHaveBeenCalledTimes(1));
    expect(invoicesApi.updateDraft).toHaveBeenCalledWith('draft-1', 4, ENTERED);
  });

  it('an untouched draft keeps every stored value', async () => {
    renderForm(DRAFT);
    await save();
    await waitFor(() => expect(invoicesApi.updateDraft).toHaveBeenCalledTimes(1));
    expect(invoicesApi.updateDraft).toHaveBeenCalledWith('draft-1', 4, STORED);
  });

  it('a removed line, and only that one, is gone', async () => {
    renderForm(DRAFT);
    await userEvent.click(
      screen.getAllByRole('button', { name: STRINGS.invoices.formRemoveLine })[0]!,
    );
    await save();
    await waitFor(() => expect(invoicesApi.updateDraft).toHaveBeenCalledTimes(1));
    expect(invoicesApi.updateDraft).toHaveBeenCalledWith('draft-1', 4, {
      ...STORED,
      lines: [STORED.lines[1]],
    });
  });
});

describe("the project's Abschlagsrechnungen in a final draft (ui/invoices.md §8.16.2)", () => {
  const sent = () => vi.mocked(invoicesApi.updateDraft).mock.calls[0]![2].deductions;

  it('AC-934: one not in the draft yet is shown and sent with its default', async () => {
    const cancelled: Invoice = { ...ABSCHLAG, id: 'a-2', number: 'RE-2026-0002' };
    const storno: Invoice = { ...cancelled, id: 's-1', number: 'ST-2026-0001' };
    setInvoices(
      ABSCHLAG,
      { ...cancelled, status: 'cancelled' },
      { ...storno, cancellationOf: 'a-2' },
      { ...ABSCHLAG, id: 'a-3', number: null, issueDate: null, status: 'draft' },
      { ...ABSCHLAG, id: 'f-1', number: 'RE-2026-0003', type: 'final' },
      { ...DRAFT, deductions: [] },
    );
    renderForm({ ...DRAFT, deductions: [] });
    for (const shown of ['RE-2026-0001', '01.02.2026', '1.190,00']) {
      expect(deduction('a-1')).toHaveTextContent(shown);
    }
    expect(deduction('a-1')).not.toHaveTextContent('Storniert');
    expect(received('a-1')).toHaveValue('1190');
    expect(deduction('a-2')).toHaveTextContent('Storniert');
    expect(received('a-2')).toHaveValue('0');

    await save();
    await waitFor(() => expect(invoicesApi.updateDraft).toHaveBeenCalledTimes(1));
    expect(sent()).toEqual([
      { invoiceId: 'a-1', cancelled: false, received: 1190 },
      { invoiceId: 'a-2', cancelled: true, received: 0 },
    ]);
  });

  it('one cancelled since the save says so and starts at its default again', async () => {
    setInvoices({ ...ABSCHLAG, status: 'cancelled' });
    renderForm(DRAFT);
    expect(deduction('a-1')).toHaveTextContent('Storniert');
    expect(received('a-1')).toHaveValue('0');
    await save();
    await waitFor(() => expect(invoicesApi.updateDraft).toHaveBeenCalledTimes(1));
    expect(sent()).toEqual([{ invoiceId: 'a-1', cancelled: true, received: 0 }]);
  });

  // The server refuses to issue what the user has not seen cancelled.
  it('AC-720: one cancelled while the form is open keeps the input and goes out as shown', async () => {
    renderForm(DRAFT);
    type(received('a-1'), '700');
    act(() => setInvoices({ ...ABSCHLAG, status: 'cancelled' }));
    expect(received('a-1')).toHaveValue('700');
    expect(deduction('a-1')).not.toHaveTextContent('Storniert');
    await save();
    await waitFor(() => expect(invoicesApi.updateDraft).toHaveBeenCalledTimes(1));
    expect(sent()).toEqual([{ invoiceId: 'a-1', cancelled: false, received: 700 }]);
  });

  it('the totals follow the received amount while typing', () => {
    renderForm({
      ...DRAFT,
      taxMode: 'standard',
      lines: [{ ...DRAFT.lines[0]!, quantity: 1, unitPrice: 5000, taxRate: 19 }],
    });
    type(received('a-1'), '900');
    const totals = screen.getByTestId('invoice-totals-preview');
    for (const shown of ['5.000,00', 'RE-2026-0001', '756,30']) {
      expect(totals).toHaveTextContent(shown);
    }
    expect(screen.getByTestId('invoice-totals-net')).toHaveTextContent('4.243,70');
    expect(screen.getByTestId('invoice-totals-tax-19')).toHaveTextContent('806,30');
    expect(screen.getByTestId('invoice-totals-gross')).toHaveTextContent('5.050,00');

    type(received('a-1'), '0');
    expect(totals).not.toHaveTextContent('RE-2026-0001');
    expect(screen.getByTestId('invoice-totals-gross')).toHaveTextContent('5.950,00');
  });

  it.each([
    ['empty', ''],
    ['not a number', '12abc'],
    ['below 0', '-1'],
    ['above the gross total', '1190,01'],
    ['finer than a cent', '10,005'],
  ])('AC-936: a received amount that is %s is marked and not saved', async (_case, value) => {
    renderForm(DRAFT);
    expect(received('a-1')).not.toHaveAccessibleDescription();

    type(received('a-1'), value);
    expect(received('a-1')).toHaveAttribute('aria-invalid', 'true');
    expect(received('a-1')).toHaveAccessibleDescription(/\S/);
    expect(screen.getByTestId('invoice-totals-gross')).toHaveTextContent('—');
    await save();
    expect(invoicesApi.updateDraft).not.toHaveBeenCalled();

    type(received('a-1'), '1190');
    expect(received('a-1')).not.toHaveAttribute('aria-invalid');
    await save();
    await waitFor(() => expect(invoicesApi.updateDraft).toHaveBeenCalledTimes(1));
  });
});
