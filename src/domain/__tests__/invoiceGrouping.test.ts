import { describe, it, expect } from 'vitest';
import { orderInvoicesWithStornoGrouping } from '../invoiceGrouping';
import type { Invoice } from '../invoice';

/** Storno grouping of the invoice lists (ui/invoices.md §8.16.1). */

function mkInvoice(id: string, cancellationOf: string | null): Invoice {
  return {
    id,
    number: cancellationOf ? `ST-2026-${id}` : `RE-2026-${id}`,
    status: 'issued',
    projectId: 'p1',
    cancellationOf,
    type: 'final',
    deductions: [],
    issuer: {
      companyName: 'Test',
      address: { street: 's', zip: 'z', city: 'c' },
      taxId: 't',
    },
    recipient: { name: 'r' },
    lines: [],
    taxMode: 'standard',
    profile: 'zugferd-en16931',
    totals: { perRate: [], netGrandTotal: 0, taxGrandTotal: 0, grossGrandTotal: 0 },
    issueDate: '2026-04-12',
    performanceDate: null,
    cancellationReason: null,
    renderedPdfBinaryDescriptorId: null,
    projectArchived: false,
    version: 1,
    createdAt: '2026-04-12T00:00:00.000Z',
    updatedAt: '2026-04-12T00:00:00.000Z',
    createdBy: null,
    updatedBy: null,
  };
}

describe('orderInvoicesWithStornoGrouping', () => {
  // The original of a Storno can be filtered out or on a page not loaded yet.
  it('puts a Storno under its original, and keeps it in place without one (#1153)', () => {
    const rows = [
      mkInvoice('a', null),
      mkInvoice('alone', 'not-in-list'),
      mkInvoice('storno-of-b', 'b'),
      mkInvoice('c', null),
      mkInvoice('b', null),
    ];
    expect(orderInvoicesWithStornoGrouping(rows).map((i) => i.id)).toEqual([
      'a',
      'alone',
      'c',
      'b',
      'storno-of-b',
    ]);
  });
});
