/**
 * AC-684, client half: the draft form opens with the stored values and sends
 * every entered one. The server reads a missing field as unchanged
 * (`invoices-routes.test.ts`), so only this test notices a lost one.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { invoicesApi } from '@/api/client';
import type { CompanyProfile, Invoice } from '@/domain/invoice';
import { STRINGS } from '@/config/strings';
import { useCompanyProfileStore } from '@/state/companyProfileStore';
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
};

const DRAFT: Invoice = {
  id: 'draft-1',
  number: null,
  status: 'draft',
  projectId: 'proj-1',
  cancellationOf: null,
  issuer: { companyName: '', address: { street: '', zip: '', city: '' }, taxId: '' },
  ...STORED,
  lines: STORED.lines.map((line) => ({ ...line, lineTotal: line.quantity * line.unitPrice })),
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

function renderForm(draft: Invoice | null) {
  render(
    <InvoiceDraftForm
      projectId="proj-1"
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
}

beforeEach(() => {
  // The company's default differs from the stored draft's mode and must not replace it.
  useCompanyProfileStore.setState({ data: PROFILE, fetch: async () => {} });
  const ok = { ok: true as const, data: DRAFT };
  vi.spyOn(invoicesApi, 'createDraft').mockResolvedValue(ok);
  vi.spyOn(invoicesApi, 'updateDraft').mockResolvedValue(ok);
  vi.spyOn(invoicesApi, 'listByProject').mockResolvedValue({
    ok: true,
    data: { data: [], total: 0 },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  useCompanyProfileStore.setState(useCompanyProfileStore.getInitialState());
});

describe('AC-684: InvoiceDraftForm — saves what was entered', () => {
  it('a new draft', async () => {
    renderForm(null);
    await userEvent.click(screen.getByRole('button', { name: STRINGS.invoices.formAddLine }));
    enterEverything();
    await save();
    await waitFor(() => expect(invoicesApi.createDraft).toHaveBeenCalledTimes(1));
    expect(invoicesApi.createDraft).toHaveBeenCalledWith('proj-1', {
      id: expect.any(String),
      ...ENTERED,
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
