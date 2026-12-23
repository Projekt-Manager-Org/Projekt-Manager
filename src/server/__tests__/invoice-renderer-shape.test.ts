/**
 * Isolated renderer contract test — exercises `InvoiceRenderer`
 * without the HTTP / DB / storage plumbing so AC-693 / AC-700
 * assertions (boilerplate text, embedded `factur-x.xml`, EN 16931 XSD
 * validation) are pinned independently of Phase D's routing layer.
 *
 * The full route-driven integration arms in `invoices-issue.test.ts`
 * cover the same shape via `POST /api/invoices/:id/issue` once the
 * route lands. This file is the route-free shape pin — the renderer
 * is pure-Node by construction and must produce the same bytes
 * regardless of where it is invoked from.
 *
 * Pins:
 *   - PDF magic = `%PDF-`.
 *   - PDF text content carries the per-mode boilerplate (AC-693).
 *   - The catalog Names tree has `factur-x.xml` as an embedded file
 *     (AC-693).
 *   - The embedded XML validates against the EN 16931 Comfort XSD
 *     (AC-693).
 *   - Line `quantity` / `unitPrice` render unrounded (AC-693).
 */
import { describe, it, expect } from 'vitest';
import { InvoiceRenderer } from '../services/InvoiceRenderer.js';
import { validateFacturXml } from '../services/invoice/xsdValidator.js';
import type { CompanyProfile, Invoice, TaxMode } from '../../domain/invoice.js';

const profile: CompanyProfile = {
  id: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
  companyName: 'Test Maler GmbH',
  address: { street: 'Werkstr. 1', zip: '10115', city: 'Berlin' },
  taxId: '111/222/33333',
  ustId: 'DE123456789',
  iban: 'DE89370400440532013000',
  accentColor: '#f60',
  footerText: 'Vielen Dank.',
  defaultTaxMode: 'standard',
  version: 1,
  updatedAt: '2026-05-12T00:00:00Z',
  updatedBy: null,
};

function makeInvoice(mode: TaxMode): Invoice {
  return {
    id: '00000000-0000-0000-0000-000000000001',
    number: 'RE-2026-0001',
    status: 'issued',
    projectId: '00000000-0000-0000-0000-000000000099',
    cancellationOf: null,
    issuer: {
      companyName: 'Test Maler GmbH',
      address: { street: 'Werkstr. 1', zip: '10115', city: 'Berlin' },
      taxId: '111/222/33333',
      ustId: 'DE123456789',
      iban: 'DE89370400440532013000',
      footerText: 'Vielen Dank.',
    },
    recipient: {
      name: 'Buyer GmbH',
      address: { street: 'Recipient Str. 1', zip: '20097', city: 'Hamburg' },
      ustId: mode === 'reverse_charge' ? 'DE987654321' : null,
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
    taxMode: mode,
    profile: 'zugferd-en16931',
    totals:
      mode === 'standard'
        ? {
            perRate: [{ taxRate: 19, netSubtotal: 1500, taxAmount: 285 }],
            netGrandTotal: 1500,
            taxGrandTotal: 285,
            grossGrandTotal: 1785,
          }
        : { perRate: [], netGrandTotal: 1500, taxGrandTotal: 0, grossGrandTotal: 1500 },
    issueDate: '2026-05-12',
    performanceDate: '2026-04-10',
    cancellationReason: null,
    renderedPdfBinaryDescriptorId: null,
    projectArchived: false,
    version: 1,
    createdAt: '2026-05-12T00:00:00Z',
    updatedAt: '2026-05-12T00:00:00Z',
    createdBy: null,
    updatedBy: null,
  };
}

async function pdfText(bytes: Uint8Array): Promise<string> {
  const { extractText, getDocumentProxy } = await import('unpdf');
  const pdf = await getDocumentProxy(bytes);
  const { text } = await extractText(pdf, { mergePages: true });
  return text;
}

describe('InvoiceRenderer — boilerplate (AC-693 shape, route-free)', () => {
  const renderer = new InvoiceRenderer();

  it('standard mode: 19% + 285 visible, no §13b anchor', async () => {
    const out = await renderer.render({
      invoice: makeInvoice('standard'),
      companyProfile: profile,
    });
    expect(Buffer.from(out.pdfBytes.slice(0, 5)).toString('utf-8')).toBe('%PDF-');
    const text = await pdfText(out.pdfBytes);
    expect(text).toContain('19%');
    expect(text).toMatch(/285[.,]?\s*(00|–|-)?/);
    expect(text).not.toContain('§ 13b UStG');
  });

  it('reverse_charge mode: contains §13b UStG, omits VAT', async () => {
    const out = await renderer.render({
      invoice: makeInvoice('reverse_charge'),
      companyProfile: profile,
    });
    const text = await pdfText(out.pdfBytes);
    expect(text).toContain('§ 13b UStG');
    expect(text).not.toContain('19%');
  });
});

describe('InvoiceRenderer — line precision (AC-693)', () => {
  it('renders quantity and a 4-dp unitPrice without rounding in the PDF and the XML', async () => {
    const invoice = makeInvoice('standard');
    invoice.lines = [{ ...invoice.lines[0]!, quantity: 1.5, unitPrice: 12.3456, lineTotal: 18.52 }];
    invoice.totals = {
      perRate: [{ taxRate: 19, netSubtotal: 18.52, taxAmount: 3.52 }],
      netGrandTotal: 18.52,
      taxGrandTotal: 3.52,
      grossGrandTotal: 22.04,
    };
    const out = await new InvoiceRenderer().render({ invoice, companyProfile: profile });

    expect(out.facturXml).toContain('<ram:ChargeAmount>12.3456</ram:ChargeAmount>');
    expect(out.facturXml).toMatch(/<ram:BilledQuantity [^>]*>1\.5<\/ram:BilledQuantity>/);
    const text = await pdfText(out.pdfBytes);
    expect(text).toContain('12,3456');
    expect(text).toMatch(/(^|\s)1,5(\s|$)/);
  });
});

describe('InvoiceRenderer — typographic characters (AC-693)', () => {
  it('prints them in every free-text field as entered', async () => {
    // Every Windows-1252 character beyond Latin-1.
    const extra = '€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ';
    const invoice = makeInvoice('standard');
    invoice.issuer = {
      ...invoice.issuer,
      companyName: 'Maler „Blau“ – Köln',
      address: { street: 'Allee 3–5', zip: '50667', city: 'Köln – Süd' },
      footerText: 'Danke … „bis bald“',
    };
    invoice.recipient = {
      ...invoice.recipient,
      name: 'O’Neill – Bau',
      address: { street: 'Weg 7–9', zip: '20097', city: 'Hamburg – Mitte' },
    };
    invoice.lines = [{ ...invoice.lines[0]!, description: extra, unit: 'm – lfd.' }];

    const out = await new InvoiceRenderer().render({ invoice, companyProfile: profile });

    const text = await pdfText(out.pdfBytes);
    for (const entered of [
      extra,
      'Maler „Blau“ – Köln',
      'Allee 3–5',
      'Köln – Süd',
      'Danke … „bis bald“',
      'O’Neill – Bau',
      'Weg 7–9',
      'Hamburg – Mitte',
      'm – lfd.',
    ]) {
      expect(text).toContain(entered);
    }
  });

  it('renders the invoice when the font lacks a character', async () => {
    const invoice = makeInvoice('standard');
    invoice.recipient = { ...invoice.recipient, name: 'Łukasz Bau' };

    const out = await new InvoiceRenderer().render({ invoice, companyProfile: profile });

    expect(await pdfText(out.pdfBytes)).toContain('ukasz Bau');
  });
});

describe('AC-693: unit codes in the XML', () => {
  it.each([
    ['h', 'HUR'],
    ['Std.', 'HUR'],
    ['lfm', 'MTR'],
    ['lfdm', 'MTR'],
    ['m²', 'MTK'],
    ['m³', 'MTQ'],
    ['Rolle', 'C62'],
  ])('%s is coded as %s', async (unit, code) => {
    const invoice = makeInvoice('standard');
    invoice.lines = [{ ...invoice.lines[0]!, unit }];
    const { facturXml } = await new InvoiceRenderer().render({ invoice, companyProfile: profile });
    expect(facturXml).toContain(`<ram:BilledQuantity unitCode="${code}">`);
  });
});

describe('InvoiceRenderer — factur-x.xml + EN 16931 XSD (AC-693 shape, route-free)', () => {
  const renderer = new InvoiceRenderer();

  it('embeds factur-x.xml in the catalog Names tree and the XML validates against the EN 16931 XSD', async () => {
    const out = await renderer.render({
      invoice: makeInvoice('standard'),
      companyProfile: profile,
    });

    // Walk the catalog Names tree to confirm the embedded file lands
    // under the exact `factur-x.xml` name. This mirrors what the
    // `extractFacturXml` helper does inside `invoices-issue.test.ts`.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pdfLib = (await import('@cantoo/pdf-lib')) as any;
    const doc = await pdfLib.PDFDocument.load(out.pdfBytes);
    const namesDict = doc.catalog.lookup(pdfLib.PDFName.of('Names'), pdfLib.PDFDict);
    const ef = namesDict.lookup(pdfLib.PDFName.of('EmbeddedFiles'), pdfLib.PDFDict);
    const arr = ef.lookup(pdfLib.PDFName.of('Names'), pdfLib.PDFArray);
    let found = false;
    for (let i = 0; i < (arr.size() as number); i += 2) {
      const entry = arr.get(i);
      let nameStr = '';
      if (entry instanceof pdfLib.PDFString) nameStr = entry.decodeText();
      if (entry instanceof pdfLib.PDFHexString) nameStr = entry.decodeText();
      if (nameStr === 'factur-x.xml') {
        found = true;
        break;
      }
    }
    expect(found).toBe(true);

    // Explicit AC-693 anchor: assert the embedded XML validates
    // against the EN 16931 Comfort XSD. The renderer also validates
    // internally and would throw before returning — this re-check
    // pins the assertion even if the internal step is ever
    // refactored away.
    await expect(validateFacturXml(out.facturXml)).resolves.toBeUndefined();
  });
});

describe('InvoiceRenderer — Storno reference (#548)', () => {
  it("prints the original's number and issue date, not its id", async () => {
    const original = makeInvoice('standard');
    const out = await new InvoiceRenderer().render({
      invoice: {
        ...original,
        id: '00000000-0000-0000-0000-000000000002',
        number: 'ST-2026-0001',
        cancellationOf: original.id,
      },
      companyProfile: profile,
      precedingInvoice: { number: 'RE-2026-0001', issueDate: '2026-10-01' },
    });
    const text = await pdfText(out.pdfBytes);
    // The fixture's own issueDate is 2026-05-12: the date must be the original's.
    expect(text).toContain('Stornierung von: RE-2026-0001 vom 01.10.2026');
    expect(text).not.toContain(original.id);
  });
});
