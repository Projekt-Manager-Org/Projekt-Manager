/**
 * AC-935: what was received on the Abschlagsrechnungen lowers the final
 * invoice (data-model.md §5.15 `deductions`, `totals`). That a save applies
 * it: `invoices-abschlag.test.ts` (AC-934).
 */
import { describe, it, expect } from 'vitest';
import {
  computeInvoiceTotals,
  deductedAmounts,
  deriveInvoiceDeduction,
  deriveInvoiceLine,
  type InvoiceDeduction,
  type TaxMode,
} from '../invoice';

const lines = (...nets: [taxRate: number, net: number][]) =>
  nets.map(([taxRate, net]) =>
    deriveInvoiceLine({ description: 'x', quantity: 1, unit: '', unitPrice: net, taxRate }),
  );

/** What was `received` on an Abschlagsrechnung over `nets`. */
function received(
  amount: number,
  mode: TaxMode,
  ...nets: [taxRate: number, net: number][]
): InvoiceDeduction {
  const abschlag = {
    id: 'a-1',
    number: 'RE-2026-0001',
    issueDate: '2026-03-02',
    taxMode: mode,
    totals: computeInvoiceTotals(lines(...nets), mode),
  };
  return deriveInvoiceDeduction(abschlag, { cancelled: false, received: amount });
}

describe('AC-935: the net amounts of a received amount', () => {
  it.each<[string, InvoiceDeduction, InvoiceDeduction['perRate']]>([
    ['takes the VAT out', received(900, 'standard', [19, 1000]), [{ taxRate: 19, net: 756.3 }]],
    [
      'splits by the gross amounts of the rates',
      received(500, 'standard', [19, 1000], [7, 100]),
      [
        { taxRate: 7, net: 38.55 },
        { taxRate: 19, net: 385.5 },
      ],
    ],
    [
      // Both rates are 127.33 gross: 50.005 each. The highest first gives 46.73 and 42.03.
      'rounds the share of the lowest rate and leaves the rest to the highest',
      received(100.01, 'standard', [19, 107], [7, 119]),
      [
        { taxRate: 7, net: 46.74 },
        { taxRate: 19, net: 42.02 },
      ],
    ],
    [
      'gives the billed net amounts when all was received',
      received(1297, 'standard', [19, 1000], [7, 100]),
      [
        { taxRate: 7, net: 100 },
        { taxRate: 19, net: 1000 },
      ],
    ],
    [
      'is the received amount itself under reverse charge',
      received(400, 'reverse_charge', [19, 1000]),
      [{ taxRate: 0, net: 400 }],
    ],
  ])('%s', (_case, deduction, perRate) => {
    expect(deduction.perRate).toEqual(perRate);
  });
});

describe('AC-935: totals with deductions', () => {
  it('lowers the net of each rate, then takes the VAT on the rest', () => {
    const deductions = [
      received(900, 'standard', [19, 1000]),
      received(500, 'standard', [19, 1000], [7, 100]),
    ];
    expect(computeInvoiceTotals(lines([19, 5000]), 'standard', deductions)).toEqual({
      perRate: [
        { taxRate: 7, netSubtotal: -38.55, taxAmount: -2.7 },
        { taxRate: 19, netSubtotal: 3858.2, taxAmount: 733.06 },
      ],
      netGrandTotal: 3819.65,
      taxGrandTotal: 730.36,
      grossGrandTotal: 4550.01,
    });
  });

  it('lowers the net total under reverse charge', () => {
    const deductions = [received(400, 'reverse_charge', [19, 1000])];
    expect(computeInvoiceTotals(lines([19, 5000]), 'reverse_charge', deductions)).toEqual({
      perRate: [],
      netGrandTotal: 4600,
      taxGrandTotal: 0,
      grossGrandTotal: 4600,
    });
  });

  it('a deduction of 0 changes nothing and adds no tax rate', () => {
    const work = lines([19, 5000]);
    const nothing = received(0, 'standard', [7, 100]);
    expect(computeInvoiceTotals(work, 'standard', [nothing])).toEqual(
      computeInvoiceTotals(work, 'standard'),
    );
  });

  it('a rate without an amount, as of a free line, is not deducted', () => {
    const deduction = received(1190, 'standard', [7, 0], [19, 1000]);
    expect(deductedAmounts([deduction])).toMatchObject([{ taxRate: 19, net: 1000 }]);
  });
});
