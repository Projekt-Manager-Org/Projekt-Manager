/**
 * API integration tests — the invoice export `POST /api/invoices/export`:
 * its archive (AC-717), its cap (AC-718) and a document that cannot be
 * read (AC-730). Runs on the seeded invoices; the manifest's form and the
 * paging are tested in `invoices-export-manifest.test.ts`.
 */

import crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { unzipSync } from 'fflate';
import { startApp, stopApp, login, authGet, authPost } from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { InvoiceBinaryService } from '../services/InvoiceBinaryService.js';

interface InvoiceWire {
  id: string;
  number: string | null;
  status: 'draft' | 'issued' | 'cancelled';
  issueDate: string | null;
  cancellationOf: string | null;
  recipient: { name: string };
  projectId: string;
  totals: { netGrandTotal: number; taxGrandTotal: number; grossGrandTotal: number };
}

/**
 * `app.inject()` returns a Buffer in `rawPayload` even when the
 * declared content type is binary. Parse the ZIP with fflate and
 * return the canonical (entry name → buffer) map plus the manifest
 * decoded as UTF-8.
 */
function parseZipResponse(body: Buffer): { entries: Map<string, Buffer>; manifest: string } {
  const decoded = unzipSync(new Uint8Array(body));
  const entries = new Map<string, Buffer>();
  for (const [name, bytes] of Object.entries(decoded)) {
    entries.set(name, Buffer.from(bytes));
  }
  const manifestBuf = entries.get('manifest.csv');
  if (!manifestBuf) throw new Error('manifest.csv missing from archive');
  return { entries, manifest: manifestBuf.toString('utf-8') };
}

/** Fetch all non-draft invoices visible to the owner — the export reference set. */
async function listNonDraftInvoices(token: string): Promise<InvoiceWire[]> {
  const res = await authGet(token, '/api/invoices?limit=500');
  expect(res.statusCode).toBe(200);
  const body = res.json() as { data: InvoiceWire[] };
  return body.data.filter((i) => i.status !== 'draft');
}

/** Fetch all draft invoices — needed for the draft-rejection arm. */
async function listDraftInvoices(token: string): Promise<InvoiceWire[]> {
  const res = await authGet(token, '/api/invoices?status=draft&limit=500');
  expect(res.statusCode).toBe(200);
  const body = res.json() as { data: InvoiceWire[] };
  return body.data;
}

describe('AC-717: POST /api/invoices/export', () => {
  let ownerToken: string;

  beforeAll(async () => {
    await startApp();
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
  });

  afterAll(async () => {
    await stopApp();
  });

  // The archive is named with the export date in Germany (data-model.md
  // §5.15, Export archive): at 23:30 UTC, Berlin is already a day ahead.
  // A year without invoices keeps the faked clock away from storage,
  // whose client would carry a learned clock offset into later tests.
  it('names the archive with the export date in Germany', async () => {
    const utcToday = new Date();
    utcToday.setUTCHours(23, 30, 0, 0);
    const berlinDate = new Date(utcToday.getTime() + 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);

    vi.useFakeTimers({ now: utcToday, toFake: ['Date'] });
    try {
      const token = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
      const res = await authPost(token, '/api/invoices/export', { filter: { year: 2000 } });
      expect(res.statusCode).toBe(200);
      expect(String(res.headers['content-disposition'])).toContain(
        `Rechnungen_2000_${berlinDate}.zip`,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('AC-789: no cache stores the archive', async () => {
    const res = await authPost(ownerToken, '/api/invoices/export', { filter: { year: 2000 } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  /** The archive holds each invoice's own document and lists each one. */
  async function expectArchiveOf(
    body: Record<string, unknown>,
    expected: InvoiceWire[],
    scope: string,
  ): Promise<void> {
    const res = await authPost(ownerToken, '/api/invoices/export', body);
    expect(res.statusCode).toBe(200);
    expect(String(res.headers['content-type'])).toContain('application/zip');
    expect(String(res.headers['content-disposition'])).toMatch(
      new RegExp(`Rechnungen_${scope}_\\d{4}-\\d{2}-\\d{2}\\.zip`),
    );
    const { entries, manifest } = parseZipResponse(res.rawPayload as Buffer);
    const numbers = expected.map((i) => i.number!).sort();
    expect([...entries.keys()].sort()).toEqual(
      ['manifest.csv', ...numbers.map((n) => `${n}.pdf`)].sort(),
    );
    const listed = manifest
      .split('\r\n')
      .slice(1, -1)
      .map((line) => line.split(';')[0]);
    expect(listed.sort()).toEqual(numbers);
    for (const inv of expected) {
      const document = await authGet(ownerToken, `/api/invoices/${inv.id}/pdf`);
      expect(document.statusCode).toBe(200);
      expect(entries.get(`${inv.number!}.pdf`)!.equals(document.rawPayload), inv.number!).toBe(
        true,
      );
    }
  }

  it('delivers the document of every issued or cancelled invoice, and no draft, without a filter', async () => {
    expect((await listDraftInvoices(ownerToken)).length).toBeGreaterThan(0);
    await expectArchiveOf({ filter: {} }, await listNonDraftInvoices(ownerToken), 'alle');
  });

  it('delivers only the selected invoices', async () => {
    const picked = (await listNonDraftInvoices(ownerToken)).slice(0, 2);
    await expectArchiveOf({ ids: picked.map((i) => i.id) }, picked, 'auswahl');
  });

  it.each(['year', 'status', 'project', 'customer', 'without cancelled', 'number', 'recipient'])(
    'delivers only what the list filter matches: %s',
    async (kind) => {
      const all = await listNonDraftInvoices(ownerToken);
      const projects = (await authGet(ownerToken, '/api/projects?limit=200')).json().data as {
        id: string;
        customerId: string;
      }[];
      const customerOf = new Map(projects.map((p) => [p.id, p.customerId]));
      // Not the newest, so that a filter that is ignored shows.
      const pick = all.at(-1)!;
      const customerId = customerOf.get(pick.projectId)!;
      const name = pickUniqueRecipientSubstring(all);
      const filters: Record<string, [Record<string, unknown>, (i: InvoiceWire) => boolean]> = {
        year: [{ year: 2024 }, (i) => i.issueDate!.startsWith('2024-')],
        status: [{ status: 'cancelled' }, (i) => i.status === 'cancelled'],
        project: [{ projectId: pick.projectId }, (i) => i.projectId === pick.projectId],
        customer: [{ customerId }, (i) => customerOf.get(i.projectId) === customerId],
        'without cancelled': [{ includeCancelled: false }, (i) => i.status !== 'cancelled'],
        number: [{ search: pick.number!.toLowerCase() }, (i) => i.number === pick.number],
        recipient: [{ search: name }, (i) => i.recipient.name.includes(name)],
      };
      const [filter, matches] = filters[kind]!;
      const expected = all.filter(matches);
      expect(expected.length).toBeGreaterThan(0);
      expect(expected.length).toBeLessThan(all.length);
      await expectArchiveOf({ filter }, expected, kind === 'year' ? '2024' : 'alle');
    },
  );

  it('takes % and _ in a search as plain text', async () => {
    await expectArchiveOf({ filter: { search: '%' } }, [], 'alle');
    await expectArchiveOf({ filter: { search: 'RE_' } }, [], 'alle');
  });

  it('AC-718: takes a selection of 5000 invoices and refuses one more', async () => {
    const ids = (n: number): string[] => Array.from({ length: n }, () => crypto.randomUUID());
    // The first unknown invoice ends the accepted one with a 404.
    const atCap = await authPost(ownerToken, '/api/invoices/export', { ids: ids(5000) });
    expect(atCap.statusCode).toBe(404);
    const over = await authPost(ownerToken, '/api/invoices/export', { ids: ids(5001) });
    expect(over.statusCode).toBe(422);
    expect(over.json().code).toBe('VALIDATION_ERROR');
  });

  it('rejects 422 when both ids and filter are provided', async () => {
    const all = await listNonDraftInvoices(ownerToken);
    const res = await authPost(ownerToken, '/api/invoices/export', {
      ids: [all[0]!.id],
      filter: { year: 2024 },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe('VALIDATION_ERROR');
  });

  it('rejects 422 when neither ids nor filter is provided', async () => {
    const res = await authPost(ownerToken, '/api/invoices/export', {});
    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe('VALIDATION_ERROR');
  });

  it('rejects 422 DRAFT_NOT_EXPORTABLE when ids includes a draft invoice', async () => {
    const drafts = await listDraftInvoices(ownerToken);
    expect(drafts.length).toBeGreaterThan(0);
    const draftId = drafts[0]!.id;

    const all = await listNonDraftInvoices(ownerToken);
    const issuedId = all[0]!.id;

    const res = await authPost(ownerToken, '/api/invoices/export', {
      // Include a non-draft id too so a regression that short-circuits
      // before resolution would still fail (the draft is at index 1).
      ids: [issuedId, draftId],
    });
    expect(res.statusCode).toBe(422);
    const body = res.json();
    expect(body.code).toBe('DRAFT_NOT_EXPORTABLE');
    expect(body.details).toBeDefined();
    expect(body.details.invoiceId).toBe(draftId);
  });

  it('rejects 404 when ids includes an unknown invoice id', async () => {
    const res = await authPost(ownerToken, '/api/invoices/export', {
      ids: ['00000000-0000-0000-0000-000000000000'],
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('NOT_FOUND');
  });

  // AC-730: a document that cannot be read mid-export fails the whole
  // export. The second of three reads fails, so a partial archive (the
  // first PDF plus the manifest) is what a regression would deliver.
  it('AC-730: delivers no archive and reports a server error when a document cannot be read', async () => {
    const picked = (await listNonDraftInvoices(ownerToken)).slice(0, 3);
    expect(picked.length).toBe(3);
    const real = InvoiceBinaryService.prototype.downloadPdf;
    let reads = 0;
    const spy = vi
      .spyOn(InvoiceBinaryService.prototype, 'downloadPdf')
      .mockImplementation(function (this: InvoiceBinaryService, invoice) {
        reads += 1;
        if (reads === 2) return Promise.reject(new Error('simulated storage read failure'));
        return real.call(this, invoice);
      });
    try {
      const res = await authPost(ownerToken, '/api/invoices/export', {
        ids: picked.map((i) => i.id),
      });

      expect(reads).toBeGreaterThanOrEqual(2);
      expect(res.statusCode).toBe(500);
      expect(String(res.headers['content-type'])).not.toMatch(/zip/);
      expect(res.headers['content-disposition']).toBeUndefined();
      expect(res.json().code).toBe('SERVER_ERROR');
    } finally {
      spy.mockRestore();
    }
  });
});

/**
 * Pick a substring that appears in exactly one invoice's recipient
 * name. Splits each recipient on whitespace, walks the resulting
 * tokens, and returns the first one that uniquely identifies its
 * invoice. Throws if no such token exists in the seeded set (would
 * indicate a seed change that this test must be updated against).
 */
function pickUniqueRecipientSubstring(invoices: InvoiceWire[]): string {
  const counts = new Map<string, number>();
  const tokensPerRow = invoices.map((i) =>
    (i.recipient?.name ?? '').split(/\s+/).filter((t) => t.length >= 4),
  );
  for (const tokens of tokensPerRow) {
    for (const t of new Set(tokens)) {
      counts.set(t, (counts.get(t) ?? 0) + 1);
    }
  }
  for (const tokens of tokensPerRow) {
    for (const t of tokens) {
      if (counts.get(t) === 1) return t;
    }
  }
  throw new Error('seed has no unique recipient token — update fixture');
}
