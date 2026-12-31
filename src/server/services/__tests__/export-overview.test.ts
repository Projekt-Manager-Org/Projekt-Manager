// @vitest-environment jsdom
/** `Übersicht.html` of the export archive (data-model.md §5.8 "Overview"). */

import { describe, it, expect } from 'vitest';
import type { ExportOverviewInput } from '../export-overview/data.js';
import { exportOverviewParts } from '../export-overview/render.js';
import type {
  Envelope,
  EnvelopeAttachment,
  EnvelopeCustomer,
  EnvelopeInvoice,
  EnvelopeProject,
} from '../../../domain/dataExchange.js';
import { SCHEMA_VERSION } from '../../../domain/dataExchange.js';

const AT = '2026-03-31T22:30:00.000Z'; // 01.04.2026, 00:30 in Germany
const stamps = { createdAt: AT, updatedAt: AT, createdBy: 'u-1', updatedBy: 'u-1' };

const customer: EnvelopeCustomer = {
  id: 'c-1',
  name: 'Café Sonnenschein',
  phone: '0221 1234',
  email: 'cafe@example.com',
  address: { street: 'Marktplatz 1', zip: '51429', city: 'Bergisch Gladbach' },
  ustId: 'DE123456789',
  notes: 'Schlüssel beim Bäcker',
  ...stamps,
};

const project: EnvelopeProject = {
  id: 'p-1',
  number: '2026-011',
  title: 'Gastraum',
  status: 'in_arbeit',
  statusChangedAt: AT,
  customerId: 'c-1',
  siteAddress: { street: 'Hofweg 2', zip: '50667', city: 'Köln' },
  plannedStart: '2026-04-01',
  plannedEnd: '2026-05-02',
  estimatedValue: '12500.00',
  notes: 'Farbton RAL 1015',
  deleted: false,
  ...stamps,
};

const attachment = (over: Partial<EnvelopeAttachment>): EnvelopeAttachment => ({
  id: 'a-1',
  projectId: 'p-1',
  status: 'ready',
  kind: 'binary',
  label: 'aufmass',
  fileName: 'Aufmaß.pdf',
  mimeType: 'application/pdf',
  sizeBytes: 10,
  createdAt: AT,
  createdBy: 'u-1',
  ...over,
});

const invoice = (over: Partial<EnvelopeInvoice>): EnvelopeInvoice => ({
  id: 'i-1',
  projectId: 'p-1',
  status: 'issued',
  number: 'RE-2026-0001',
  issueDate: '2026-04-10',
  performanceDate: '2026-04-09',
  taxMode: 'standard',
  profile: 'zugferd-en16931',
  issuer: {} as EnvelopeInvoice['issuer'],
  recipient: { name: 'Café Sonnenschein GmbH', address: customer.address, ustId: null },
  lines: [
    {
      description: 'Anstrich Decke',
      quantity: 2.5,
      unit: 'm²',
      unitPrice: 400,
      lineTotal: 1000,
      taxRate: 19,
    },
  ],
  totals: {
    perRate: [{ taxRate: 19, netSubtotal: 1000, taxAmount: 190 }],
    netGrandTotal: 1000,
    taxGrandTotal: 190,
    grossGrandTotal: 1190,
  },
  cancellationOf: null,
  type: 'final',
  deductions: [],
  cancellationReason: null,
  renderedPdfBinaryDescriptorId: 'pdf-1',
  ...stamps,
  ...over,
});

function input(over: Partial<Envelope> = {}): ExportOverviewInput {
  const user = (id: string, displayName: string) =>
    ({ id, displayName }) as Envelope['users'][number];
  return {
    envelope: {
      schema_version: SCHEMA_VERSION,
      exported_at: AT,
      users: [user('u-1', 'Thomas Berger'), user('u-2', 'Jan Weiß')],
      company_profile: [
        { companyName: 'Maler Berger GmbH' } as Envelope['company_profile'][number],
      ],
      customers: [customer],
      projects: [project],
      project_workers: [{ projectId: 'p-1', userId: 'u-2' }],
      project_messages: [],
      invoices: [],
      invoice_sequence: [],
      attachments: [],
      ...over,
    },
    pathById: new Map(),
    missing: [],
  };
}

const htmlOf = (of: ExportOverviewInput) => [...exportOverviewParts(of)].join('');

function open(of: ExportOverviewInput): Document {
  const html = htmlOf(of);
  expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
  return new DOMParser().parseFromString(html, 'text/html');
}

/** Puts the page in the DOM and runs its script; a parsed script does not run on its own. */
function mount(of: ExportOverviewInput): void {
  const page = open(of);
  const script = document.createElement('script');
  script.textContent = page.querySelector('script')!.textContent;
  document.body.innerHTML = page.body.innerHTML;
  document.body.append(script);
}

const text = (node: Element | null) => node!.textContent!.replace(/\u00a0/g, ' ');
const section = (doc: Document, id: string) => doc.getElementById(id)!.closest('.part')!;
const openInvoices = (doc: Document) =>
  [...section(doc, 'rechnungen').querySelectorAll('tbody tr')].map(text);

describe('AC-583: the overview', () => {
  it('says when the export was made, in German time, how to open the files and what is not in it', () => {
    const doc = open(input());
    const header = text(doc.querySelector('header'));
    expect(header).toContain('Maler Berger GmbH');
    expect(header).toContain('Stand: 01.04.2026, 00:30 Uhr');
    expect(header).toMatch(/ZIP-Archiv entpacken/);
    const footer = text(doc.querySelector('footer'));
    expect(footer).toMatch(/Nicht enthalten: Papierkorb, Aktivität und Benachrichtigungsregeln/);
    expect(footer).toMatch(/nicht verschlüsselt/);
    expect(footer).toMatch(/„Technik“/);
    expect(text(doc.body)).not.toMatch(/In diesem Export fehl/);
  });

  it('has a title without a company name', () => {
    const doc = open(
      input({
        company_profile: [{ companyName: '' } as Envelope['company_profile'][number]],
      }),
    );
    expect(text(doc.querySelector('h1'))).toBe('Kunden, Projekte und Rechnungen');
  });

  it('lists every project with number, title, customer and state', () => {
    const second = { ...project, id: 'p-2', number: '2026-012', title: 'Keller' };
    const rows = section(open(input({ projects: [project, second] })), 'projekte');
    expect([...rows.querySelectorAll('tbody tr')].map(text)).toEqual([
      '2026-012KellerCafé SonnenscheinIn Arbeit',
      '2026-011GastraumCafé SonnenscheinIn Arbeit',
    ]);
  });

  it('shows only what holds every search word, also after "Back"', () => {
    const other = { ...customer, id: 'c-2', name: 'Autohaus Krüger', notes: null };
    const of = input({ customers: [customer, other], invoices: [invoice({})] });
    mount(of);

    const field = document.querySelector<HTMLInputElement>('#suche')!;
    const clear = document.querySelector<HTMLButtonElement>('#leeren')!;
    const allShown = () =>
      [...document.querySelectorAll<HTMLElement>('[data-find]')].every((e) => !e.hidden) &&
      [...document.querySelectorAll<HTMLElement>('.part')].every((e) => !e.hidden);
    const shown = () =>
      [...document.querySelectorAll<HTMLElement>('[data-find]')]
        .filter((e) => !e.hidden && !e.closest<HTMLElement>('.part')!.hidden)
        .map((e) => e.id || e.closest('.part')!.querySelector('h2')!.id);
    const all = ['rechnungen', 'k-c-2', 'k-c-1', 'projekte'];
    const search = (words: string, event: Event, on: EventTarget) => {
      field.value = words;
      on.dispatchEvent(event);
      return shown();
    };
    const type = (words: string) => search(words, new Event('input'), field);

    expect(shown()).toEqual(all);
    expect(clear.hidden).toBe(true);
    expect(type('sonnenschein 2026-011')).toEqual(['rechnungen', 'k-c-1', 'projekte']);
    expect(clear.hidden).toBe(false);
    expect(type('KRÜGER')).toEqual(['k-c-2']);
    expect(document.getElementById('nichts')!.hidden).toBe(true);
    expect(type('krüger 2026-011')).toEqual([]);
    expect(document.getElementById('nichts')!.hidden).toBe(false);
    expect(type('')).toEqual(all);
    expect(clear.hidden).toBe(true);
    // The browser fills the field in again without an input event.
    expect(search('krüger', new Event('pageshow'), window)).toEqual(['k-c-2']);
    expect(clear.hidden).toBe(false);

    clear.click();
    expect(field.value).toBe('');
    expect(clear.hidden).toBe(true);
    expect(allShown()).toBe(true);
    expect(document.activeElement).toBe(field);

    expect(type('krüger')).toEqual(['k-c-2']);
    field.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    expect(field.value).toBe('');
    expect(clear.hidden).toBe(true);
    expect(allShown()).toBe(true);
  });

  it('needs no network: nothing is loaded from elsewhere', () => {
    const html = htmlOf(input());
    expect(html).not.toMatch(/(src|href)="(https?:)?\/\//);
    expect(html).not.toMatch(/@import|url\(/);
  });

  it('shows every field of a customer and a project', () => {
    const doc = open(input());
    const shown = text(section(doc, 'kunden'));
    for (const value of [
      'Café Sonnenschein',
      '0221 1234',
      'cafe@example.com',
      'Marktplatz 1, 51429 Bergisch Gladbach',
      'DE123456789',
      'Schlüssel beim Bäcker',
      '2026-011',
      'Gastraum',
      'In Arbeit',
      'Hofweg 2, 50667 Köln',
      '01.04. – 02.05.2026',
      '12.500,00 €',
      'Jan Weiß',
      'Farbton RAL 1015',
    ]) {
      expect(shown).toContain(value);
    }
    expect(shown).not.toContain('Archiviert');
  });

  it('marks an archived project', () => {
    const doc = open(input({ projects: [{ ...project, deleted: true }] }));
    expect(text(doc.getElementById('p-p-1'))).toContain('Archiviert');
  });

  it('shows a customer without a project', () => {
    const lonely = { ...customer, id: 'c-2', name: 'Älter & Söhne', address: null };
    const doc = open(input({ customers: [customer, lonely] }));
    const names = [...doc.querySelectorAll('.customer h3')].map(text);
    expect(names).toEqual(['Älter & Söhne', 'Café Sonnenschein']);
  });

  it('shows the messages of a project with author and time, oldest first', () => {
    const message = { projectId: 'p-1', createdBy: 'u-2' };
    const doc = open(
      input({
        project_messages: [
          { ...message, id: 'm-2', text: 'Fertig', createdAt: '2026-04-03T08:00:00.000Z' },
          {
            ...message,
            id: 'm-1',
            text: 'Decke\nzuerst',
            createdAt: '2026-04-02T08:00:00.000Z',
            createdBy: null,
          },
        ],
      }),
    );
    const shown = text(doc.getElementById('p-p-1'));
    expect(shown).toMatch(
      /Benutzer.*02\.04\.2026, 10:00.*Decke\nzuerst.*Jan Weiß.*03\.04\.2026, 10:00.*Fertig/s,
    );
  });

  it('links documents and shows photos as pictures, with label and upload date', () => {
    const of = input({
      attachments: [
        attachment({}),
        attachment({
          id: 'a-2',
          kind: 'photo',
          label: 'foto',
          fileName: 'IMG #1.jpg',
          mimeType: 'image/jpeg',
        }),
      ],
    });
    of.pathById = new Map([
      ['a-1', 'Projekte/2026-011 Gastraum/Aufmaß.pdf'],
      ['a-2', 'Projekte/2026-011 Gastraum/IMG #1.jpg'],
    ]);
    const shown = open(of).getElementById('p-p-1')!;
    const link = [...shown.querySelectorAll('a')].find((a) => text(a) === 'Aufmaß.pdf')!;
    expect(decodeURIComponent(link.getAttribute('href')!)).toBe(
      'Projekte/2026-011 Gastraum/Aufmaß.pdf',
    );
    expect(text(link.closest('li'))).toContain('Aufmaß · 01.04.2026');
    const photo = shown.querySelector('img')!;
    // `#` would end the path.
    expect(photo.getAttribute('src')).toBe('Projekte/2026-011%20Gastraum/IMG%20%231.jpg');
    expect(photo.closest('a')!.getAttribute('href')).toBe(photo.getAttribute('src'));
    expect(text(photo.closest('a'))).toContain('01.04.2026');
    expect(text(photo.closest('a'))).toContain('Foto');
  });

  it('shows a video as a tile in its own group, not among the documents', () => {
    const of = input({
      attachments: [
        attachment({}),
        attachment({
          id: 'a-2',
          kind: 'video',
          label: 'sonstiges',
          fileName: 'clip.mp4',
          mimeType: 'video/mp4',
        }),
      ],
    });
    of.pathById = new Map([
      ['a-1', 'Projekte/2026-011 Gastraum/Aufmaß.pdf'],
      ['a-2', 'Projekte/2026-011 Gastraum/clip.mp4'],
    ]);
    const shown = open(of).getElementById('p-p-1')!;
    expect([...shown.querySelectorAll('h5')].map(text)).toEqual(['Dokumente', 'Videos (1)']);
    const documents = shown.querySelector('h5')!.nextElementSibling!;
    expect(text(documents)).toContain('Aufmaß.pdf');
    expect(text(documents)).not.toContain('clip.mp4');
    const videoHeading = [...shown.querySelectorAll('h5')].find((h) => text(h) === 'Videos (1)')!;
    const tile = videoHeading.nextElementSibling!.querySelector('a')!;
    expect(tile.getAttribute('href')).toBe('Projekte/2026-011%20Gastraum/clip.mp4');
    expect(text(tile)).toContain('▶');
    expect(text(tile)).toContain('clip.mp4');
    expect(text(tile)).toContain('Sonstiges · 01.04.2026');
    expect(shown.querySelector('img')).toBeNull();
  });

  it('shows no document group for a project with only a video', () => {
    const of = input({
      attachments: [
        attachment({
          kind: 'video',
          label: 'sonstiges',
          fileName: 'clip.mp4',
          mimeType: 'video/mp4',
        }),
      ],
    });
    of.pathById = new Map([['a-1', 'Projekte/2026-011 Gastraum/clip.mp4']]);
    const shown = open(of).getElementById('p-p-1')!;
    expect([...shown.querySelectorAll('h5')].map(text)).toEqual(['Videos (1)']);
  });
});

describe('AC-583: invoices in the overview', () => {
  it('lists as open what is issued, no Storno, and in a project that is not Erledigt', () => {
    const done = { ...project, id: 'p-2', number: '2026-012', status: 'erledigt' as const };
    const of = input({
      projects: [project, done],
      invoices: [
        invoice({}),
        invoice({ id: 'i-2', number: 'RE-2026-0002', projectId: 'p-2' }),
        invoice({ id: 'i-3', number: 'RE-2026-0003', status: 'cancelled' }),
        invoice({ id: 'i-4', number: 'ST-2026-0001', cancellationOf: 'i-3' }),
        invoice({ id: 'i-5', number: null, issueDate: null, status: 'draft' }),
      ],
    });
    const doc = open(of);
    const rows = openInvoices(doc);
    expect(rows).toHaveLength(1);
    for (const value of [
      'RE-2026-0001',
      '10.04.2026',
      'Café Sonnenschein',
      '2026-011 Gastraum',
      'In Arbeit',
      '1.190,00 €',
    ]) {
      expect(rows[0]).toContain(value);
    }
    expect(text(section(doc, 'rechnungen'))).toContain('Zahlungseingänge sind hier nicht erfasst');

    const all = text(doc.getElementById('p-p-1'));
    expect(all).toMatch(/RE-2026-0001.*Ausgestellt/s);
    expect(all).toMatch(/RE-2026-0003.*Storniert/s);
    expect(all).toMatch(/ST-2026-0001.*Storno/s);
    expect(all).toContain('Entwurf');
  });

  it('lists an Abschlagsrechnung as open until its project has a final invoice that counts', () => {
    const other = { ...project, id: 'p-2', number: '2026-012' };
    const abschlag = invoice({ id: 'i-2', number: 'RE-2026-0002', type: 'abschlag' });
    const numbers = (...others: EnvelopeInvoice[]) =>
      openInvoices(
        open(input({ projects: [project, other], invoices: [abschlag, ...others] })),
      ).map((row) => /RE-2026-\d{4}/.exec(row)![0]);
    const storno = invoice({ id: 'i-3', number: 'ST-2026-0001', cancellationOf: 'i-1' });

    expect(numbers()).toEqual(['RE-2026-0002']);
    expect(numbers(invoice({ status: 'draft', number: null, issueDate: null }))).toEqual([
      'RE-2026-0002',
    ]);
    expect(numbers(invoice({}))).toEqual(['RE-2026-0001']);
    expect(numbers(invoice({ status: 'cancelled' }), storno)).toEqual(['RE-2026-0002']);
    expect(numbers(invoice({ projectId: 'p-2' }))).toContain('RE-2026-0002');
  });

  it('names an Abschlagsrechnung as one, among the open invoices and under its project', () => {
    const named = (type: EnvelopeInvoice['type']) => {
      const doc = open(input({ invoices: [invoice({ type })] }));
      return [openInvoices(doc)[0]!, text(doc.getElementById('p-p-1'))].map((shown) =>
        shown.includes('Abschlagsrechnung'),
      );
    };
    expect(named('abschlag')).toEqual([true, true]);
    expect(named('final')).toEqual([false, false]);
  });

  it('links the PDF, and only there, not among the documents', () => {
    const of = input({
      invoices: [invoice({})],
      attachments: [attachment({ id: 'pdf-1', label: 'rechnung', fileName: 'RE-2026-0001.pdf' })],
    });
    of.pathById = new Map([['pdf-1', 'Projekte/2026-011 Gastraum/RE-2026-0001.pdf']]);
    const shown = open(of).getElementById('p-p-1')!;
    const links = [...shown.querySelectorAll('a')].filter((a) => a.href.endsWith('.pdf'));
    expect(links.map(text)).toEqual(['RE-2026-0001']);
    expect(text(shown)).not.toContain('Anstrich Decke');
  });

  it('shows recipient, lines and deductions of an invoice without a PDF', () => {
    const deductions = [
      {
        invoiceId: 'i-9',
        number: 'RE-2026-0009',
        issueDate: '2026-03-02',
        cancelled: false,
        received: 595,
        perRate: [{ taxRate: 19, net: 500 }],
      },
    ];
    const of = input({ invoices: [invoice({ deductions })] });
    of.missing = [{ attachmentId: 'pdf-1', projectId: 'p-1', fileName: 'RE-2026-0001.pdf' }];
    const shown = text(open(of).getElementById('p-p-1'));
    expect(shown).toContain('Café Sonnenschein GmbH, Marktplatz 1, 51429 Bergisch Gladbach');
    expect(shown).toContain('Anstrich Decke');
    expect(shown).toContain('2,5 m²');
    expect(shown).toContain('400,00 €');
    expect(shown).toContain('1.000,00 €');
    expect(shown).toMatch(/RE-2026-0009.*02\.03\.2026.*500,00 €/s);
  });
});

it('AC-907: the overview says how many files are missing of how many, and names each with its project', () => {
  const of = input({ attachments: [attachment({}), attachment({ id: 'a-2', fileName: 'b.pdf' })] });
  of.pathById = new Map([['a-1', 'Projekte/2026-011 Gastraum/Aufmaß.pdf']]);
  of.missing = [{ attachmentId: 'a-2', projectId: 'p-1', fileName: 'b.pdf' }];
  const doc = open(of);
  const notice = text(doc.querySelector('.gaps'));
  expect(notice).toContain('In diesem Export fehlt 1 von 2 Dateien. Alles andere ist enthalten.');
  expect(notice).toMatch(/b\.pdf.*2026-011 Gastraum/);
  expect(text(doc.getElementById('p-p-1'))).toContain('Fehlt in diesem Export: b.pdf');
});

it('AC-907: with every file missing, the overview says the other data is there', () => {
  const of = input();
  of.missing = [{ attachmentId: 'a-1', projectId: 'p-1', fileName: 'a.pdf' }];
  expect(text(open(of).querySelector('.gaps'))).toContain(
    'In diesem Export fehlt 1 von 1 Dateien. Die übrigen Daten sind enthalten.',
  );
});

it('AC-912: what users entered stays text everywhere', () => {
  const evil = `</script><script>alert(1)</script><img src=x onerror=alert(1)>"'&`;
  const address = { street: evil, zip: evil, city: evil };
  const of = input({
    users: [{ id: 'u-1', displayName: evil } as Envelope['users'][number]],
    company_profile: [{ companyName: evil } as Envelope['company_profile'][number]],
    customers: [
      { ...customer, name: evil, phone: evil, email: evil, address, ustId: evil, notes: evil },
    ],
    projects: [{ ...project, number: evil, title: evil, siteAddress: address, notes: evil }],
    project_workers: [{ projectId: 'p-1', userId: 'u-1' }],
    project_messages: [
      { id: 'm-1', projectId: 'p-1', text: evil, createdAt: AT, createdBy: 'u-1' },
    ],
    invoices: [
      invoice({
        number: evil,
        recipient: { name: evil, address, ustId: evil },
        lines: [{ ...invoice({}).lines[0]!, description: evil, unit: evil }],
      }),
    ],
    attachments: [
      attachment({ fileName: evil }),
      attachment({ id: 'a-2', kind: 'photo', label: 'foto', fileName: evil }),
    ],
  });
  of.pathById = new Map([
    ['a-1', 'Projekte/x/a" onclick="alert(1).pdf'],
    ['a-2', 'Projekte/x/b.jpg'],
  ]);
  of.missing = [{ attachmentId: 'a-3', projectId: 'p-1', fileName: evil }];
  const doc = open(of);

  // Only the page's own search script; no element or attribute from the data.
  const own = open(input());
  const scripts = (d: Document) => [...d.querySelectorAll('script')].map((s) => s.textContent);
  expect(scripts(doc)).toEqual(scripts(own));
  expect(scripts(own)).toHaveLength(1);
  expect(doc.querySelectorAll('img')).toHaveLength(1);
  const attributes = [...doc.querySelectorAll('*')].flatMap((e) => e.getAttributeNames());
  expect(attributes.filter((name) => name.startsWith('on'))).toEqual([]);
  for (const a of doc.querySelectorAll('a')) {
    expect(a.getAttribute('href')).toMatch(/^(#|Projekte\/)/);
  }
  expect(text(doc.getElementById('p-p-1'))).toContain(evil);
});
