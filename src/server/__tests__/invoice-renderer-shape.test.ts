/**
 * The rendered invoice document (AC-693, data-model.md §5.15), without
 * database, routes or storage. The Storno's reference to its original:
 * `invoices-cancel.test.ts`. Signed XML amounts:
 * `factur-x-schematron.test.ts`.
 */
import { describe, it, expect } from 'vitest';
import { InvoiceRenderer } from '../services/InvoiceRenderer.js';
import type { PrecedingInvoice } from '../services/invoice/facturXmlBuilder.js';
import { drawInvoicePdf } from '../services/invoice/pdfDrawer.js';
import { validateFacturXml } from '../services/invoice/xsdValidator.js';
import type { CompanyProfile, Invoice, TaxMode } from '../../domain/invoice.js';
import { pdfA3Violations } from '../../test/verapdf.js';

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
    type: 'final',
    deductions: [],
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

/** No text font carries the emoji. */
function makeInvoiceBeyondFont(): Invoice {
  const invoice = makeInvoice('standard');
  return { ...invoice, recipient: { ...invoice.recipient, name: '🏠 Haus Bau' } };
}

async function pdfText(bytes: Uint8Array): Promise<string> {
  const { extractText, getDocumentProxy } = await import('unpdf');
  const pdf = await getDocumentProxy(bytes);
  const { text } = await extractText(pdf, { mergePages: true });
  return text;
}

/**
 * What the PDF prints, page by page, with runs of whitespace collapsed.
 * `lowest`: the lowest baseline apart from the page number.
 */
async function pdfPages(bytes: Uint8Array): Promise<{ text: string; lowest: number }[]> {
  const { getDocumentProxy } = await import('unpdf');
  const pdf = await getDocumentProxy(bytes);
  const pages: { text: string; lowest: number }[] = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const { items } = await (await pdf.getPage(n)).getTextContent();
    const drawn = items as { str: string; transform: number[] }[];
    pages.push({
      text: drawn
        .map((item) => item.str)
        .join(' ')
        .replace(/\s+/g, ' '),
      lowest: Math.min(
        ...drawn
          .filter(({ str }) => str.trim() && !str.startsWith('Seite '))
          .map((item) => item.transform[5]!),
      ),
    });
  }
  return pages;
}

/** Every value differs from the others, so a missing one cannot hide. */
function makeDetailedInvoice(): Invoice {
  const base = makeInvoice('standard');
  return {
    ...base,
    recipient: { ...base.recipient, name: 'Buyer & <Söhne> GmbH', ustId: 'DE987654321' },
    lines: [
      {
        description:
          'Wände & Decken <Altbau> zweimal streichen, inklusive Grundierung und Abdecken der Möbel',
        quantity: 1.2345,
        unit: 'm²',
        unitPrice: 12.3456,
        lineTotal: 15.24,
        taxRate: 7,
      },
      {
        description: 'Anfahrt',
        quantity: 2,
        unit: 'h',
        unitPrice: 50,
        lineTotal: 100,
        taxRate: 19,
      },
    ],
    totals: {
      perRate: [
        { taxRate: 7, netSubtotal: 15.24, taxAmount: 1.07 },
        { taxRate: 19, netSubtotal: 100, taxAmount: 19 },
      ],
      netGrandTotal: 115.24,
      taxGrandTotal: 20.07,
      grossGrandTotal: 135.31,
    },
  };
}

describe('AC-693: what the rendered document says', () => {
  const renderer = new InvoiceRenderer();

  it('the PDF prints every value of a standard invoice', async () => {
    const out = await renderer.render({ invoice: makeDetailedInvoice(), companyProfile: profile });
    const [page] = await pdfPages(out.pdfBytes);
    for (const printed of [
      'Test Maler GmbH',
      'Werkstr. 1',
      '10115 Berlin',
      'Steuer-Nr.: 111/222/33333',
      'USt-IdNr.: DE123456789',
      'IBAN: DE89370400440532013000',
      'Buyer & <Söhne> GmbH',
      'Recipient Str. 1',
      '20097 Hamburg',
      'USt-IdNr.: DE987654321',
      'Rechnungsnummer: RE-2026-0001',
      'Rechnungsdatum: 12.05.2026',
      'Leistungsdatum: 10.04.2026',
      'Wände & Decken <Altbau> zweimal streichen, inklusive Grundierung und Abdecken der Möbel 1,2345 m² 12,3456 € 7% 15,24 €',
      'Anfahrt 2 h 50,00 € 19% 100,00 €',
      'Nettobetrag 115,24 €',
      'zzgl. 7% USt auf 15,24 € 1,07 €',
      'zzgl. 19% USt auf 100,00 € 19,00 €',
      'Gesamtsteuer 20,07 €',
      'Bruttobetrag 135,31 €',
      'Vielen Dank.',
    ]) {
      expect(page!.text).toContain(printed);
    }
    expect(page!.text).not.toContain('§ 13b UStG');
  });

  it('a reverse-charge PDF names the rule and shows no VAT', async () => {
    const out = await renderer.render({
      invoice: makeInvoice('reverse_charge'),
      companyProfile: profile,
    });
    const [page] = await pdfPages(out.pdfBytes);
    expect(page!.text).toContain('Steuerschuldnerschaft des Leistungsempfängers gemäß § 13b UStG.');
    expect(page!.text).not.toMatch(/%|USt auf|USt-Satz|Gesamtsteuer/);
  });

  it.each([
    ['2026-04-10', 'Voraussichtliches Leistungsdatum: 10.04.2026'],
    [null, 'Leistungszeitpunkt noch nicht vereinbart'],
  ])(
    'an Abschlagsrechnung with the date %s is titled as one; it and its Storno say when the work is expected',
    async (performanceDate, printed) => {
      const invoice: Invoice = { ...makeInvoice('standard'), type: 'abschlag', performanceDate };
      const pages = async (of: Invoice, precedingInvoice?: PrecedingInvoice) => {
        const { pdfBytes } = await renderer.render({
          invoice: of,
          companyProfile: profile,
          ...(precedingInvoice && { precedingInvoice }),
        });
        return (await pdfPages(pdfBytes))[0]!.text;
      };
      const own = await pages(invoice);
      const storno = await pages(
        { ...invoice, number: 'ST-2026-0001', cancellationOf: invoice.id },
        { number: 'RE-2026-0001', issueDate: '2026-05-12' },
      );

      expect(own).toMatch(/Abschlagsrechnung Rechnungsnummer: RE-2026-0001/);
      expect(storno).toMatch(/Stornorechnung Rechnungsnummer: ST-2026-0001/);
      for (const text of [own, storno]) {
        expect(text).toContain(printed);
        expect(text).not.toMatch(/(?<!Voraussichtliches )Leistungsdatum/);
      }
    },
  );

  /** 5,000 net of work in two lines, 900 of 1,190 received on one of two Abschlagsrechnungen. */
  function makeInvoiceWithDeductions(mode: TaxMode): Invoice {
    const invoice = makeInvoice(mode);
    const [line] = invoice.lines;
    const deduction = (n: number, received: number, net: number) => ({
      invoiceId: `00000000-0000-0000-0000-00000000001${n}`,
      number: `RE-2026-001${n}`,
      issueDate: '2026-03-02',
      cancelled: false,
      received,
      perRate: [{ taxRate: mode === 'standard' ? 19 : 0, net }],
    });
    return {
      ...invoice,
      lines: [2000, 3000].map((net) => ({ ...line!, unitPrice: net, lineTotal: net })),
      deductions: [deduction(1, 900, mode === 'standard' ? 756.3 : 900), deduction(2, 0, 0)],
      totals:
        mode === 'standard'
          ? {
              perRate: [{ taxRate: 19, netSubtotal: 4243.7, taxAmount: 806.3 }],
              netGrandTotal: 4243.7,
              taxGrandTotal: 806.3,
              grossGrandTotal: 5050,
            }
          : { perRate: [], netGrandTotal: 4100, taxGrandTotal: 0, grossGrandTotal: 4100 },
    };
  }

  it('a final invoice prints the sum of its lines, each deduction other than 0 and the totals after them', async () => {
    const { pdfBytes } = await renderer.render({
      invoice: makeInvoiceWithDeductions('standard'),
      companyProfile: profile,
    });
    const { text } = (await pdfPages(pdfBytes))[0]!;
    expect(text).toMatch(
      /5\.000,00 €.*abzgl\. Abschlagsrechnung RE-2026-0011 vom 02\.03\.2026.*756,30 €.*Nettobetrag 4\.243,70 €.*Bruttobetrag 5\.050,00 €/,
    );
    const deduction = /abzgl\..*(?=Nettobetrag)/.exec(text)![0];
    expect(deduction).toContain('19%');
    // Neither what was received nor its VAT.
    expect(deduction).not.toMatch(/900,00|143,70/);
    expect(text).not.toContain('RE-2026-0012');
  });

  it('under reverse charge a deduction shows no rate', async () => {
    const { pdfBytes } = await renderer.render({
      invoice: makeInvoiceWithDeductions('reverse_charge'),
      companyProfile: profile,
    });
    const { text } = (await pdfPages(pdfBytes))[0]!;
    expect(text).toMatch(/abzgl\. Abschlagsrechnung RE-2026-0011 vom 02\.03\.2026.*900,00 €/);
    expect(text).not.toContain('%');
  });

  it('long names and addresses do not run into each other', async () => {
    const invoice = makeInvoice('standard');
    const long = 'Wohnungseigentümergemeinschaft Musterstraße 12-14, vertreten durch';
    invoice.recipient = {
      ...invoice.recipient,
      name: `${long} Hausverwaltung Meier GmbH`,
      address: { street: `${long} Hinterhaus`, zip: '20097', city: `${long} Hamburg` },
    };
    invoice.issuer = {
      ...invoice.issuer,
      companyName: 'Malerbetrieb und Raumausstattung Mustermann & Söhne Nachfolger GmbH & Co. KG',
      address: { street: `${long} Werkhof`, zip: '10115', city: 'Berlin' },
    };
    const out = await renderer.render({ invoice, companyProfile: profile });

    const { getDocumentProxy } = await import('unpdf');
    const pdf = await getDocumentProxy(new Uint8Array(out.pdfBytes));
    const { items } = await (await pdf.getPage(1)).getTextContent();
    const drawn = (items as { str: string; transform: number[]; width: number }[])
      .filter(({ str }) => str.trim())
      .map(({ str, transform, width }) => ({
        str,
        left: transform[4]!,
        right: transform[4]! + width,
        y: transform[5]!,
      }));
    const colliding = drawn.flatMap((a) =>
      drawn
        .filter((b) => b.y === a.y && b.left > a.left && b.left < a.right)
        .map((b) => `${a.str} | ${b.str}`),
    );
    expect(colliding).toEqual([]);

    const [page] = await pdfPages(out.pdfBytes);
    for (const word of ['Meier GmbH', 'Hinterhaus', 'Hamburg', 'Co. KG', 'Werkhof']) {
      expect(page!.text).toContain(word);
    }
  });

  it('a long invoice continues on further pages, wherever its lines end, and loses nothing', async () => {
    // The page number sits at 30.
    const PAGE_NUMBER_TOP = 40;
    const invoice = makeInvoice('standard');
    const footerText = `${'Zahlbar innerhalb von 14 Tagen ohne Abzug. '.repeat(20)}Vielen Dank.`;
    invoice.issuer.footerText = footerText;
    invoice.deductions = makeInvoiceWithDeductions('standard').deductions.map((d) => ({
      ...d,
      received: 900,
      perRate: [
        { taxRate: 7, net: 100 },
        { taxRate: 19, net: 666.39 },
      ],
    }));
    const [line] = invoice.lines;
    let longest = 0;
    for (let count = 25; count <= 50; count++) {
      invoice.lines = Array.from({ length: count }, (_, i) => ({
        ...line!,
        description: `Posten-${i + 1}.`,
      }));
      // Drawn directly: only the pages matter here, and 26 schema checks of the XML cost a third of the time.
      const pages = await pdfPages(await drawInvoicePdf(invoice, '<x/>', profile));
      longest = Math.max(longest, pages.length);
      for (const page of pages) {
        expect(page.lowest, `${count} lines`).toBeGreaterThan(PAGE_NUMBER_TOP);
      }
      const text = pages
        .map((page) => page.text)
        .join(' ')
        .replace(/Seite \d+ \/ \d+ /g, '');
      for (const { description } of invoice.lines) expect(text).toContain(description);
      for (const { number } of invoice.deductions) {
        expect(text.split(`abzgl. Abschlagsrechnung ${number}`)).toHaveLength(3);
      }
      expect(text).toContain('Bruttobetrag');
      expect(text).toContain(footerText);
    }
    expect(longest).toBeGreaterThan(1);
  });

  it('the XML carries the profile, parties, dates and lines', async () => {
    const { facturXml } = await renderer.render({
      invoice: makeDetailedInvoice(),
      companyProfile: profile,
    });
    for (const element of [
      '<ram:ID>urn:cen.eu:en16931:2017</ram:ID>',
      '<ram:ID>RE-2026-0001</ram:ID>',
      '<ram:Name>Test Maler GmbH</ram:Name>',
      '<ram:LineOne>Werkstr. 1</ram:LineOne>',
      '<ram:PostcodeCode>10115</ram:PostcodeCode>',
      '<ram:CityName>Berlin</ram:CityName>',
      '<ram:ID schemeID="FC">111/222/33333</ram:ID>',
      '<ram:ID schemeID="VA">DE123456789</ram:ID>',
      '<ram:Name>Buyer &amp; &lt;Söhne&gt; GmbH</ram:Name>',
      '<ram:LineOne>Recipient Str. 1</ram:LineOne>',
      '<ram:PostcodeCode>20097</ram:PostcodeCode>',
      '<ram:CityName>Hamburg</ram:CityName>',
      '<ram:ID schemeID="VA">DE987654321</ram:ID>',
      '<udt:DateTimeString format="102">20260512</udt:DateTimeString>',
      '<udt:DateTimeString format="102">20260410</udt:DateTimeString>',
      '<ram:Name>Anfahrt</ram:Name>',
      '>1.2345</ram:BilledQuantity>',
      '<ram:ChargeAmount>12.3456</ram:ChargeAmount>',
    ]) {
      expect(facturXml).toContain(element);
    }
  });

  it('the XML replaces characters that XML 1.0 forbids, in every text (#1420)', async () => {
    // A vertical tab, a form feed, a control character, a noncharacter; the emoji is allowed.
    const forbidden = (text: string) => `${text}\v1\f2\u00023\uFFFF4🏠`;
    const replaced = (text: string) => `${text}\n1\n2\uFFFD3\uFFFD4🏠`;
    const address = (of: string) => ({
      street: forbidden(`${of}-Str.`),
      zip: forbidden(`${of}-PLZ`),
      city: forbidden(`${of}-Ort`),
    });
    const invoice = makeInvoice('standard');
    invoice.issuer = {
      ...invoice.issuer,
      companyName: forbidden('Firma'),
      address: address('Firma'),
      taxId: forbidden('Steuernummer'),
      ustId: forbidden('Firma-USt'),
    };
    invoice.recipient = {
      name: forbidden('Kunde'),
      address: address('Kunde'),
      ustId: forbidden('Kunde-USt'),
    };
    invoice.lines = [{ ...invoice.lines[0]!, description: forbidden('Wand') }];

    // Rejects if the XML fails the schema.
    const { facturXml } = await renderer.render({ invoice, companyProfile: profile });

    for (const text of [
      ...['Firma', 'Firma-Str.', 'Firma-PLZ', 'Firma-Ort', 'Steuernummer', 'Firma-USt'],
      ...['Kunde', 'Kunde-Str.', 'Kunde-PLZ', 'Kunde-Ort', 'Kunde-USt'],
      'Wand',
    ]) {
      expect(facturXml).toContain(`>${replaced(text)}<`);
    }
  });
});

describe('AC-693: typographic characters in the PDF', () => {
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

  it('prints names beyond Windows-1252 (#1407)', async () => {
    const invoice = makeInvoice('standard');
    invoice.recipient = { ...invoice.recipient, name: 'Łukasz Dvořák & Şahin GmbH' };

    const out = await new InvoiceRenderer().render({ invoice, companyProfile: profile });

    expect(await pdfText(out.pdfBytes)).toContain('Łukasz Dvořák & Şahin GmbH');
  });

  it('prints no gap for an invisible character, such as a pasted soft hyphen (#1407)', async () => {
    const invoice = makeInvoice('standard');
    invoice.lines = [{ ...invoice.lines[0]!, description: 'Fassaden\u00ADfarbe Tief\u200Bgrund' }];

    const out = await new InvoiceRenderer().render({ invoice, companyProfile: profile });

    expect(await pdfText(out.pdfBytes)).toContain('Fassadenfarbe Tiefgrund');
  });

  it('renders the invoice when the font lacks a character', async () => {
    const out = await new InvoiceRenderer().render({
      invoice: makeInvoiceBeyondFont(),
      companyProfile: profile,
    });

    expect(await pdfText(out.pdfBytes)).toContain('Haus Bau');
  });
});

describe('AC-693: the document is a PDF/A-3 (#1407)', () => {
  it('passes veraPDF: each tax mode, a Storno, a character the font lacks, one XML forbids', async () => {
    const renderer = new InvoiceRenderer();
    const pdf = async (invoice: Invoice, precedingInvoice?: PrecedingInvoice) =>
      (await renderer.render({ invoice, companyProfile: profile, precedingInvoice })).pdfBytes;
    const original = makeInvoice('standard');
    const storno: Invoice = { ...original, number: 'ST-2026-0001', cancellationOf: original.id };
    // The metadata, which is XML, names the company (#1420).
    const xmlForbidden = makeInvoice('standard');
    xmlForbidden.issuer.companyName = 'Maler\uFFFFMeier';

    const violations = pdfA3Violations({
      standard: await pdf(original),
      'reverse-charge': await pdf(makeInvoice('reverse_charge')),
      storno: await pdf(storno, { number: 'RE-2026-0001', issueDate: '2026-05-12' }),
      'beyond-font': await pdf(makeInvoiceBeyondFont()),
      'xml-forbidden': await pdf(xmlForbidden),
    });

    expect(violations).toEqual({
      standard: [],
      'reverse-charge': [],
      storno: [],
      'beyond-font': [],
      'xml-forbidden': [],
    });
  }, 120_000); // The first run pulls the image.

  it('its metadata announces the Factur-X invoice and its profile', async () => {
    const { pdfBytes } = await new InvoiceRenderer().render({
      invoice: makeInvoice('standard'),
      companyProfile: profile,
    });

    const { getDocumentProxy } = await import('unpdf');
    const { metadata } = await (await getDocumentProxy(new Uint8Array(pdfBytes))).getMetadata();
    const field = (name: string) => metadata?.get(name) as unknown;
    expect(field('fx:documenttype')).toBe('INVOICE');
    expect(field('fx:documentfilename')).toBe('factur-x.xml');
    expect(field('fx:version')).toBe('1.0');
    expect(field('fx:conformancelevel')).toBe('EN 16931');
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

describe('AC-693: the PDF embeds factur-x.xml', () => {
  it('under that name, as rendered and valid against the EN 16931 schema', async () => {
    const out = await new InvoiceRenderer().render({
      invoice: makeInvoice('standard'),
      companyProfile: profile,
    });

    const { getDocumentProxy } = await import('unpdf');
    const pdf = await getDocumentProxy(new Uint8Array(out.pdfBytes));
    const attachments = [...((await pdf.getAttachments()) ?? new Map())];
    const [id] = attachments.find(([, { filename }]) => filename === 'factur-x.xml')!;
    const embedded = await pdf.getAttachmentContent(id);
    expect(new TextDecoder().decode(embedded!)).toBe(out.facturXml);
    await expect(validateFacturXml(out.facturXml)).resolves.toBeUndefined();
  });
});
