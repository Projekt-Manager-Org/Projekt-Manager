/**
 * What an export contains and how its manifest is written (AC-717), and
 * the export cap (AC-718). Runs on made-up invoices, without a database.
 */

import { describe, it, expect } from 'vitest';
import type { Invoice } from '../../domain/invoice.js';
import type { AuthUser } from '../middleware/auth.js';
import { buildManifestCsv, resolveExportInvoices } from '../services/InvoiceExportService.js';
import type { InvoiceService, ListInvoicesOpts } from '../services/InvoiceService.js';

function invoice(fields: Partial<Invoice>): Invoice {
  return {
    number: 'RE-2026-0001',
    issueDate: '2026-01-02',
    status: 'issued',
    cancellationOf: null,
    type: 'final',
    deductions: [],
    recipient: { name: 'Müller GmbH' },
    totals: { netGrandTotal: 10, taxGrandTotal: 1.9, grossGrandTotal: 11.9 },
    ...fields,
  } as unknown as Invoice;
}

/** The manifest's single data row for a Storno addressed to `name`. */
function stornoRow(name: string): string {
  const csv = buildManifestCsv([
    invoice({
      number: 'ST-2026-0001',
      cancellationOf: 'original-id',
      recipient: { name },
      totals: { perRate: [], netGrandTotal: -10, taxGrandTotal: -1.9, grossGrandTotal: -11.9 },
    }),
  ]);
  return csv.slice(csv.indexOf('\r\n') + 2);
}

const rowWithNameCell = (cell: string): string =>
  `ST-2026-0001;02.01.2026;${cell};-10,00;-1,90;-11,90;Storno;Rechnung\r\n`;

describe('AC-717: buildManifestCsv recipient name', () => {
  it.each([
    ['=1+1', "'=1+1"],
    ['+1+1', "'+1+1"],
    ['-1+1', "'-1+1"],
    ['@SUM(1)', "'@SUM(1)"],
    ['＝1+1', "'＝1+1"],
    ['＋1+1', "'＋1+1"],
    ['－1+1', "'－1+1"],
    ['＠SUM(1)', "'＠SUM(1)"],
    ['\t=1+1', "\t'=1+1"],
    ['\r=1+1', `"\r'=1+1"`],
    ['\n=1+1', `"\n'=1+1"`],
    [' =1+1', "' =1+1"],
  ])('marks leading formula %j as text and leaves negative totals numeric', (name, cell) => {
    expect(stornoRow(name)).toBe(rowWithNameCell(cell));
  });

  // The row starts unquoted, so under another import separator these
  // characters end a cell or row and quoting the name would not help.
  it.each([
    ['Foo,=1+1,bar', "Foo,'=1+1,bar"],
    ['Foo\t=1+1\tbar', "Foo\t'=1+1\tbar"],
    ['Foo\n=1+1', `"Foo\n'=1+1"`],
    ['Foo\r\n=1+1', `"Foo\r\n'=1+1"`],
    ['Foo, =1+1,bar', "Foo,' =1+1,bar"],
    ['Foo,=1+1,=2+2,bar', "Foo,'=1+1,'=2+2,bar"],
  ])('marks formula %j after a possible cell boundary', (name, cell) => {
    expect(stornoRow(name)).toBe(rowWithNameCell(cell));
  });

  it('keeps the text marker inside the quotes when the name needs escaping', () => {
    expect(stornoRow('=HYPERLINK("x";"y")')).toBe(rowWithNameCell(`"'=HYPERLINK(""x"";""y"")"`));
  });

  it.each(['Müller GmbH', 'Müller, Schmidt GmbH', 'Meier-Schulz', 'A=B KG'])(
    'does not mark ordinary name %j',
    (name) => {
      expect(stornoRow(name)).toBe(rowWithNameCell(name));
    },
  );
});

describe('AC-717: the manifest', () => {
  it('lists each invoice in the German spreadsheet form, a cancelled one, a Storno and an Abschlagsrechnung named as such', () => {
    const csv = buildManifestCsv([
      invoice({
        number: 'RE-2025-0009',
        issueDate: '2025-12-31',
        status: 'cancelled',
        recipient: { name: 'Bau; Söhne "Nord"' },
        totals: {
          perRate: [],
          netGrandTotal: 1234.5,
          taxGrandTotal: 234.56,
          grossGrandTotal: 1469.06,
        },
      }),
      invoice({ type: 'abschlag' }),
      invoice({ number: 'ST-2026-0001', cancellationOf: 'x', type: 'abschlag' }),
    ]);
    expect(csv).toBe(
      '\uFEFF' +
        'Nr.;Datum;Empfänger;Netto;USt;Brutto;Status;Art\r\n' +
        'RE-2025-0009;31.12.2025;"Bau; Söhne ""Nord""";1234,50;234,56;1469,06;Storniert;Rechnung\r\n' +
        'RE-2026-0001;02.01.2026;Müller GmbH;10,00;1,90;11,90;Ausgestellt;Abschlagsrechnung\r\n' +
        'ST-2026-0001;02.01.2026;Müller GmbH;10,00;1,90;11,90;Storno;Abschlagsrechnung\r\n',
    );
  });
});

describe('the invoices of an export', () => {
  const caller = {} as AuthUser;

  /** Serves `rows` page by page, as the invoice list does. */
  const listing = (rows: Invoice[], total = rows.length): InvoiceService =>
    ({
      list: async (_caller: AuthUser, { offset = 0, limit = rows.length }: ListInvoicesOpts) => ({
        data: rows.slice(offset, offset + limit),
        total,
      }),
    }) as unknown as InvoiceService;

  it('AC-717: takes every match of a filter, however many pages the list needs', async () => {
    const rows = Array.from({ length: 1200 }, (_, i) =>
      invoice({ number: `RE-2026-${String(i + 1).padStart(4, '0')}` }),
    );
    const { invoices } = await resolveExportInvoices(listing(rows), caller, { filter: {} });
    expect(invoices.map((i) => i.number)).toEqual(rows.map((i) => i.number));
  });

  it('AC-717: orders them by issue date, then number, oldest first', async () => {
    const rows = [
      invoice({ number: 'RE-2026-0002', issueDate: '2026-02-01' }),
      invoice({ number: 'RE-2026-0003', issueDate: '2026-01-05' }),
      invoice({ number: 'RE-2026-0001', issueDate: '2026-02-01' }),
      invoice({ number: 'RE-2025-0009', issueDate: '2025-12-31' }),
    ];
    const { invoices } = await resolveExportInvoices(listing(rows), caller, { filter: {} });
    expect(invoices.map((i) => i.number)).toEqual([
      'RE-2025-0009',
      'RE-2026-0003',
      'RE-2026-0001',
      'RE-2026-0002',
    ]);
  });

  it('AC-718: takes a filter that matches 5000 invoices and refuses one more', async () => {
    const rows = [invoice({})];
    await expect(
      resolveExportInvoices(listing(rows, 5000), caller, { filter: {} }),
    ).resolves.toBeDefined();
    await expect(
      resolveExportInvoices(listing(rows, 5001), caller, { filter: {} }),
    ).rejects.toMatchObject({
      code: 'EXPORT_TOO_LARGE',
      statusCode: 422,
      details: { total: 5001, cap: 5000 },
    });
  });
});
