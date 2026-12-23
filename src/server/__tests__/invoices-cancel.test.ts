/**
 * API integration tests — invoice cancellation: the Storno and what stays
 * unchanged (AC-702, AC-703, AC-704), its document (AC-693) and refused
 * cancellations (AC-705).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import { sql } from 'drizzle-orm';
import {
  startApp,
  stopApp,
  login,
  authGet,
  authPost,
  authPut,
  expectedVersion,
} from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { calendarDateDE } from '../../domain/dateFormat.js';
import { createDatabase } from '../db/connection.js';

// The year of the issue date (AC-690).
const year = Number(calendarDateDE(new Date()).slice(0, 4));

interface Project {
  id: string;
  status: string;
}

interface SseConnection {
  write(chunk: string): void;
}

interface SseBusModule {
  subscribe(c: SseConnection): void;
  unsubscribe(c: SseConnection): void;
}

async function loadBus(): Promise<SseBusModule> {
  const path = '../sse/bus.js';
  return (await import(/* @vite-ignore */ path)) as unknown as SseBusModule;
}

interface SubscribedFake extends SseConnection {
  chunks: string[];
}

function subscribeFake(bus: SseBusModule): SubscribedFake {
  const conn: SubscribedFake = {
    chunks: [],
    write(chunk: string): void {
      this.chunks.push(chunk);
    },
  };
  bus.subscribe(conn);
  return conn;
}

function countInvoiceChanged(conn: SubscribedFake): number {
  const matches = conn.chunks.join('').match(/event: invoice_changed\n/g);
  return matches ? matches.length : 0;
}

function countStorageUsageChanged(conn: SubscribedFake): number {
  const matches = conn.chunks.join('').match(/event: storage_usage_changed\n/g);
  return matches ? matches.length : 0;
}

/**
 * Wait until `predicate()` returns true, polling every 10 ms up to
 * `ms` milliseconds. Matches the pattern in
 * `attachments-events-route.test.ts`.
 */
async function waitFor(predicate: () => boolean, ms = 500): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise<void>((r) => setTimeout(r, 10));
  }
  return predicate();
}

// ---------------------------------------------------------------------
// Helpers.
// ---------------------------------------------------------------------

async function rechnungFaelligProjectId(
  ownerToken: string,
  skipIds: Set<string> = new Set(),
): Promise<string> {
  const res = await authGet(ownerToken, '/api/projects?status=rechnung_faellig&limit=200');
  const rows = (res.json().data as Project[]).filter((p) => !skipIds.has(p.id));
  if (rows.length === 0) throw new Error('seed missing project in rechnung_faellig');
  return rows[0]!.id;
}

async function ensureCompanyProfileComplete(
  ownerToken: string,
  companyName = 'Test Maler GmbH',
): Promise<void> {
  const res = await authPut(ownerToken, '/api/company-profile', {
    ...(await expectedVersion(ownerToken, '/api/company-profile')),
    companyName,
    address: { street: 'Werkstr. 1', zip: '10115', city: 'Berlin' },
    taxId: '111/222/33333',
    ustId: 'DE123456789',
    defaultTaxMode: 'standard',
  });
  expect([200, 204]).toContain(res.statusCode);
}

async function createDraft(
  ownerToken: string,
  projectId: string,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const res = await authPost(ownerToken, '/api/invoices', {
    projectId,
    lines: [
      {
        description: 'Anstrich Fassade',
        quantity: 1,
        unit: 'pauschal',
        unitPrice: 1500,
        taxRate: 19,
      },
    ],
    performanceDate: '2026-04-10',
    ...overrides,
  });
  if (res.statusCode !== 201) {
    throw new Error(`createDraft failed ${res.statusCode} ${res.body}`);
  }
  return res.json().id as string;
}

/** Issue a draft via the route, returning the issued invoice id. */
async function issueDraft(ownerToken: string, draftId: string): Promise<string> {
  const res = await authPost(
    ownerToken,
    `/api/invoices/${draftId}/issue`,
    await expectedVersion(ownerToken, `/api/invoices/${draftId}`),
  );
  if (res.statusCode !== 200) {
    throw new Error(`issueDraft failed ${res.statusCode} ${res.body}`);
  }
  return res.json().id as string;
}

/** Read a single invoice row's full state via direct SQL. */
async function readInvoiceRow(id: string): Promise<Record<string, unknown> | null> {
  const { db, pool } = createDatabase();
  try {
    const res = await db.execute(
      sql`SELECT id, number, status, project_id, cancellation_of, tax_mode, profile,
                 issuer, recipient, lines, totals, issue_date, performance_date,
                 cancellation_reason, rendered_pdf_binary_descriptor_id,
                 created_at, updated_at, created_by, updated_by
            FROM invoices WHERE id = ${id}`,
    );
    return (res.rows[0] as Record<string, unknown>) ?? null;
  } finally {
    await pool.end();
  }
}

async function countAuditRowsForInvoice(invoiceId: string): Promise<number> {
  const { db, pool } = createDatabase();
  try {
    const res = await db.execute(
      sql`SELECT COUNT(*)::int AS c FROM audit_log
            WHERE entity_type = 'invoice' AND entity_id = ${invoiceId}`,
    );
    return (res.rows[0] as { c: number }).c;
  } finally {
    await pool.end();
  }
}

/**
 * What a cancel could add: invoices on the project, Storno numbers
 * handed out, audit rows.
 */
async function projectInvoiceState(
  projectId: string,
): Promise<{ invoices: number; stornoNumbers: number; auditRows: number }> {
  const { db, pool } = createDatabase();
  try {
    const res = await db.execute(
      sql`SELECT
            (SELECT COUNT(*)::int FROM invoices WHERE project_id = ${projectId}) AS invoices,
            (SELECT COALESCE(SUM(next_value), 0)::int FROM invoice_sequence
              WHERE kind = 'storno') AS "stornoNumbers",
            (SELECT COUNT(*)::int FROM audit_log) AS "auditRows"`,
    );
    return res.rows[0] as { invoices: number; stornoNumbers: number; auditRows: number };
  } finally {
    await pool.end();
  }
}

/** Direct-insert a draft row. */
async function seedDraftInvoice(projectId: string): Promise<string> {
  const { db, pool } = createDatabase();
  try {
    const id = crypto.randomUUID();
    const issuer = { companyName: '', address: { street: '', zip: '', city: '' }, taxId: '' };
    const recipient = { name: 'R', address: { street: 'S', zip: '12345', city: 'C' } };
    const lines = [
      { description: 'T', quantity: 1, unit: 'p', unitPrice: 1, lineTotal: 1, taxRate: 19 },
    ];
    const totals = { perRate: [], netGrandTotal: 1, taxGrandTotal: 0, grossGrandTotal: 1 };
    await db.execute(sql`
      INSERT INTO invoices (id, project_id, status, tax_mode, profile,
        issuer, recipient, lines, totals)
      VALUES (${id}, ${projectId}, 'draft', 'standard', 'zugferd-en16931',
              ${JSON.stringify(issuer)}::jsonb,
              ${JSON.stringify(recipient)}::jsonb,
              ${JSON.stringify(lines)}::jsonb,
              ${JSON.stringify(totals)}::jsonb)
    `);
    return id;
  } finally {
    await pool.end();
  }
}

// ---------------------------------------------------------------------
// Tests.
// ---------------------------------------------------------------------

describe('Invoice cancellation — the Storno and its original', () => {
  let ownerToken: string;
  let projectId: string;

  beforeAll(async () => {
    await startApp();
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    await ensureCompanyProfileComplete(ownerToken);
    projectId = await rechnungFaelligProjectId(ownerToken);
  });

  afterAll(async () => {
    await stopApp();
  });

  /** The next value of a sequence of this year. */
  async function nextValue(kind: 'invoice' | 'storno'): Promise<number> {
    const { db, pool } = createDatabase();
    try {
      const res = await db.execute(
        sql`SELECT next_value FROM invoice_sequence WHERE year = ${year} AND kind = ${kind}`,
      );
      return Number((res.rows[0] as { next_value: string } | undefined)?.next_value ?? 1);
    } finally {
      await pool.end();
    }
  }

  it('AC-694, AC-702, AC-703, AC-704: marks the original cancelled and issues its Storno; the project keeps its state', async () => {
    const draftId = await createDraft(ownerToken, projectId, {
      taxMode: 'reverse_charge',
      recipient: {
        name: 'Kunde GmbH',
        address: { street: 'Kundenstr. 2', zip: '20095', city: 'Hamburg' },
        ustId: 'DE222222222',
      },
      lines: [
        { description: 'Spachteln', quantity: 2, unit: 'h', unitPrice: 45.5, taxRate: 0 },
        { description: 'Streichen', quantity: 3, unit: 'm²', unitPrice: 8.1234, taxRate: 0 },
      ],
    });
    const originalId = await issueDraft(ownerToken, draftId);
    const beforeRow = (await readInvoiceRow(originalId))!;
    const auditBefore = await countAuditRowsForInvoice(originalId);
    // The Storno takes the original's issuer, not the profile of today.
    await ensureCompanyProfileComplete(ownerToken, 'Umbenannt GmbH');
    const invoiceNext = await nextValue('invoice');
    const stornoNext = await nextValue('storno');
    const reason = 'Tippfehler '.repeat(182).slice(0, 2000);

    const bus = await loadBus();
    const conn = subscribeFake(bus);
    try {
      const cancelRes = await authPost(ownerToken, `/api/invoices/${originalId}/cancel`, {
        reason,
      });
      expect(cancelRes.statusCode).toBe(200);
      const { original, storno } = cancelRes.json();

      // Its own sequence; the invoices' one stays where it was.
      expect(storno.number).toBe(`ST-${year}-${String(stornoNext).padStart(4, '0')}`);
      expect(await nextValue('storno')).toBe(stornoNext + 1);
      expect(await nextValue('invoice')).toBe(invoiceNext);

      const negate = (n: number): number => -n;
      const originalLines = beforeRow.lines as Array<{ unitPrice: number; lineTotal: number }>;
      expect((await readInvoiceRow(storno.id as string))!).toMatchObject({
        status: 'issued',
        cancellation_of: originalId,
        project_id: projectId,
        issuer: beforeRow.issuer,
        recipient: beforeRow.recipient,
        tax_mode: 'reverse_charge',
        profile: beforeRow.profile,
        performance_date: beforeRow.performance_date,
        lines: originalLines.map((line) => ({
          ...line,
          unitPrice: negate(line.unitPrice),
          lineTotal: negate(line.lineTotal),
        })),
        cancellation_reason: reason,
      });

      // AC-708: the original changes in nothing but its status.
      expect(original.id).toBe(originalId);
      expect(original.status).toBe('cancelled');
      const kept = ({ updated_at: _at, updated_by: _by, ...row }: Record<string, unknown>) => row;
      expect(kept((await readInvoiceRow(originalId))!)).toEqual({
        ...kept(beforeRow),
        status: 'cancelled',
      });

      // AC-623: one audit row for each of the two invoices.
      expect((await countAuditRowsForInvoice(originalId)) - auditBefore).toBe(1);
      expect(await countAuditRowsForInvoice(storno.id as string)).toBe(1);
      const { db, pool } = createDatabase();
      try {
        const cancelRow = await db.execute(sql`
          SELECT action FROM audit_log
          WHERE entity_id = ${originalId}
          ORDER BY created_at DESC LIMIT 1
        `);
        expect(cancelRow.rows[0]).toMatchObject({ action: 'invoice:cancel' });
        const stornoRow = await db.execute(sql`
          SELECT action, ancestor_entity_type, ancestor_entity_id
          FROM audit_log WHERE entity_id = ${storno.id}
        `);
        expect(stornoRow.rows[0]).toEqual({
          action: 'invoice:issue',
          ancestor_entity_type: 'project',
          ancestor_entity_id: projectId,
        });
      } finally {
        await pool.end();
      }

      const proj = await authGet(ownerToken, `/api/projects/${projectId}`);
      expect(proj.json().status).toBe('abgerechnet');

      await waitFor(() => countInvoiceChanged(conn) === 1);
      expect(countInvoiceChanged(conn)).toBe(1);
      // The Storno's PDF raised the visible storage total.
      expect(countStorageUsageChanged(conn)).toBe(1);
    } finally {
      bus.unsubscribe(conn);
    }
  });

  it('AC-703: refuses a reason over 2000 characters and cancels nothing', async () => {
    const pid = await rechnungFaelligProjectId(ownerToken, new Set([projectId]));
    const id = await issueDraft(ownerToken, await createDraft(ownerToken, pid));
    const before = await projectInvoiceState(pid);

    const res = await authPost(ownerToken, `/api/invoices/${id}/cancel`, {
      reason: 'x'.repeat(2001),
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe('VALIDATION_ERROR');
    expect((await readInvoiceRow(id))!.status).toBe('issued');
    expect(await projectInvoiceState(pid)).toEqual(before);
  });
});

type Totals = {
  perRate: { taxRate: number; netSubtotal: number; taxAmount: number }[];
  netGrandTotal: number;
  taxGrandTotal: number;
  grossGrandTotal: number;
};

function negated(t: Totals): Totals {
  return {
    perRate: t.perRate.map((p) => ({
      taxRate: p.taxRate,
      netSubtotal: -p.netSubtotal,
      taxAmount: -p.taxAmount,
    })),
    netGrandTotal: -t.netGrandTotal,
    taxGrandTotal: -t.taxGrandTotal,
    grossGrandTotal: -t.grossGrandTotal,
  };
}

/** Direct-insert an issued row whose `totals` are given verbatim. */
async function seedIssuedInvoice(projectId: string, unitPrice: number, totals: Totals) {
  const { db, pool } = createDatabase();
  try {
    const id = crypto.randomUUID();
    const number = `RE-${year}-${String(90_000_000 + crypto.randomInt(9_999_999))}`;
    const issuer = {
      companyName: 'Test Maler GmbH',
      address: { street: 'Werkstr. 1', zip: '10115', city: 'Berlin' },
      taxId: '111/222/33333',
      ustId: 'DE123456789',
    };
    const recipient = { name: 'R', address: { street: 'S', zip: '12345', city: 'C' } };
    const lines = [
      { description: 'T', quantity: 1, unit: 'p', unitPrice, lineTotal: unitPrice, taxRate: 19 },
    ];
    await db.execute(sql`
      INSERT INTO invoices (id, number, project_id, status, tax_mode, profile,
        issuer, recipient, lines, totals, issue_date, performance_date)
      VALUES (${id}, ${number}, ${projectId}, 'issued', 'standard', 'zugferd-en16931',
              ${JSON.stringify(issuer)}::jsonb,
              ${JSON.stringify(recipient)}::jsonb,
              ${JSON.stringify(lines)}::jsonb,
              ${JSON.stringify(totals)}::jsonb,
              '2026-04-10', '2026-04-10')
    `);
    return id;
  } finally {
    await pool.end();
  }
}

describe('Invoice cancellation — Storno names its original (AC-693, #548)', () => {
  let ownerToken: string;

  beforeAll(async () => {
    await startApp();
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    await ensureCompanyProfileComplete(ownerToken);
  });

  afterAll(async () => {
    await stopApp();
  });

  it("the Storno PDF is titled Stornorechnung and prints the original's number and issue date, not its id", async () => {
    // Seeded with issue_date 2026-04-10, so the original's date differs
    // from the Storno's own (today) and a wrong date source shows.
    const pid = await rechnungFaelligProjectId(ownerToken);
    const originalId = await seedIssuedInvoice(pid, 100, {
      perRate: [{ taxRate: 19, netSubtotal: 100, taxAmount: 19 }],
      netGrandTotal: 100,
      taxGrandTotal: 19,
      grossGrandTotal: 119,
    });
    const originalNumber = (await authGet(ownerToken, `/api/invoices/${originalId}`)).json()
      .number as string;
    const cancelRes = await authPost(ownerToken, `/api/invoices/${originalId}/cancel`, {});
    expect(cancelRes.statusCode).toBe(200);
    const { id: stornoId, number: stornoNumber } = cancelRes.json().storno;

    const pdf = await authGet(ownerToken, `/api/invoices/${stornoId}/pdf`);
    expect(pdf.statusCode).toBe(200);
    const { extractText, getDocumentProxy } = await import('unpdf');
    const { text } = await extractText(await getDocumentProxy(new Uint8Array(pdf.rawPayload)), {
      mergePages: true,
    });
    expect(text).toContain('Stornorechnung');
    expect(text).toContain(`Stornierung von: ${originalNumber} vom 10.04.2026`);
    expect(text).not.toContain(originalId);
    expect(text).toContain(`Rechnungsnummer: ${stornoNumber}`);
    expect(text).toContain('-119,00 €');
  });
});

describe('Invoice cancellation — Storno totals (AC-703)', () => {
  let ownerToken: string;
  let projectId: string;

  beforeAll(async () => {
    await startApp();
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    await ensureCompanyProfileComplete(ownerToken);
    projectId = await rechnungFaelligProjectId(ownerToken);
  });

  afterAll(async () => {
    await stopApp();
  });

  it('negates the stored totals, not a re-derivation of them', async () => {
    // 1.50 net @ 19 % = 0.285 VAT; a row issued under float rounding
    // froze 0.28. Re-deriving would give the Storno −0.29.
    const frozen: Totals = {
      perRate: [{ taxRate: 19, netSubtotal: 1.5, taxAmount: 0.28 }],
      netGrandTotal: 1.5,
      taxGrandTotal: 0.28,
      grossGrandTotal: 1.78,
    };
    const originalId = await seedIssuedInvoice(projectId, 1.5, frozen);

    const res = await authPost(ownerToken, `/api/invoices/${originalId}/cancel`, {});
    expect(res.statusCode).toBe(200);
    expect(res.json().storno.totals).toEqual(negated(frozen));
  });
});

describe('Invoice cancellation — refused (AC-705)', () => {
  let ownerToken: string;
  let projectId: string;

  beforeAll(async () => {
    await startApp();
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    await ensureCompanyProfileComplete(ownerToken);
    projectId = await rechnungFaelligProjectId(ownerToken);
  });

  afterAll(async () => {
    await stopApp();
  });

  it('cancel on a draft → 409 INVOICE_NOT_ISSUED, no state change', async () => {
    const draftId = await seedDraftInvoice(projectId);
    const beforeRow = await readInvoiceRow(draftId);

    const res = await authPost(ownerToken, `/api/invoices/${draftId}/cancel`);
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('INVOICE_NOT_ISSUED');

    const afterRow = await readInvoiceRow(draftId);
    expect(afterRow).toEqual(beforeRow);
  });

  it('cancel on an already-cancelled row → 409 INVOICE_ALREADY_CANCELLED, no state change', async () => {
    // Issue, then cancel, then attempt to cancel again.
    const draftId = await createDraft(ownerToken, projectId);
    const originalId = await issueDraft(ownerToken, draftId);
    const firstCancel = await authPost(ownerToken, `/api/invoices/${originalId}/cancel`);
    expect(firstCancel.statusCode).toBe(200);

    const beforeRow = await readInvoiceRow(originalId);
    expect(beforeRow).not.toBeNull();
    expect(beforeRow!.status).toBe('cancelled');

    const second = await authPost(ownerToken, `/api/invoices/${originalId}/cancel`);
    expect(second.statusCode).toBe(409);
    expect(second.json().code).toBe('INVOICE_ALREADY_CANCELLED');

    const afterRow = await readInvoiceRow(originalId);
    expect(afterRow).toEqual(beforeRow);
  });

  it('cancel on a Storno → 409 CONFLICT, no state change', async () => {
    // Issuing moves a project out of `rechnung_faellig`; take one still in it.
    const pid = await rechnungFaelligProjectId(ownerToken);
    const draftId = await createDraft(ownerToken, pid);
    const originalId = await issueDraft(ownerToken, draftId);
    const firstCancel = await authPost(ownerToken, `/api/invoices/${originalId}/cancel`);
    expect(firstCancel.statusCode).toBe(200);
    const stornoId = firstCancel.json().storno.id as string;

    const beforeRow = await readInvoiceRow(stornoId);
    expect(beforeRow!.status).toBe('issued');
    const before = await projectInvoiceState(pid);

    const res = await authPost(ownerToken, `/api/invoices/${stornoId}/cancel`);
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('CONFLICT');

    expect(await readInvoiceRow(stornoId)).toEqual(beforeRow);
    expect(await projectInvoiceState(pid)).toEqual(before);
  });
});
