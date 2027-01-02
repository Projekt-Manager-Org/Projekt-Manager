/**
 * API integration tests — invoice amounts and line limits: derived line
 * totals and totals (AC-685), refused draft saves (AC-686) and stored
 * lines that must not be issued (AC-697).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { sql } from 'drizzle-orm';
import {
  getDb,
  startApp,
  stopApp,
  login,
  authGet,
  authPost,
  authPatch,
  authPut,
  expectedVersion,
  projectIdsInStatus,
} from '../../test/api-helpers.js';
import { expectSoundInvoices } from '../../test/invoiceRules.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { calendarDateDE } from '../../domain/dateFormat.js';
import { createDatabase } from '../db/connection.js';

// The year of the issue date (AC-690).
const year = Number(calendarDateDE(new Date()).slice(0, 4));

const LINE = {
  description: 'Anstrich Fassade',
  quantity: 10,
  unit: 'h',
  unitPrice: 100,
  taxRate: 19,
};

/** The #525 repro line: the client claims 1.00 for 10 × 100.00. */
const TAMPERED_LINE = { ...LINE, lineTotal: 1 };

interface StoredLine {
  lineTotal: number;
}

async function withDb<T>(
  fn: (db: ReturnType<typeof createDatabase>['db']) => Promise<T>,
): Promise<T> {
  const { db, pool } = createDatabase();
  try {
    return await fn(db);
  } finally {
    await pool.end();
  }
}

async function readSequenceNextValue(): Promise<number | null> {
  return withDb(async (db) => {
    const res = await db.execute(
      sql`SELECT next_value FROM invoice_sequence WHERE year = ${year} AND kind = 'invoice'`,
    );
    if (res.rows.length === 0) return null;
    return Number((res.rows[0] as { next_value: string | number }).next_value);
  });
}

async function countInvoices(projectId: string): Promise<number> {
  return withDb(async (db) => {
    const res = await db.execute(
      sql`SELECT COUNT(*)::int AS c FROM invoices WHERE project_id = ${projectId}`,
    );
    return (res.rows[0] as { c: number }).c;
  });
}

async function readStoredLines(invoiceId: string): Promise<StoredLine[]> {
  return withDb(async (db) => {
    const res = await db.execute(sql`SELECT lines FROM invoices WHERE id = ${invoiceId}`);
    return (res.rows[0] as { lines: StoredLine[] }).lines;
  });
}

async function rechnungFaelligProjectId(ownerToken: string): Promise<string> {
  const [id] = await projectIdsInStatus(ownerToken, 'rechnung_faellig');
  if (!id) throw new Error('seed missing project in rechnung_faellig');
  return id;
}

describe('Invoice amounts and line limits', () => {
  let ownerToken: string;
  let projectId: string;

  beforeAll(async () => {
    await startApp();
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    projectId = await rechnungFaelligProjectId(ownerToken);
  });

  afterAll(async () => {
    await expectSoundInvoices(getDb());
    await stopApp();
  });

  /** Tax taken per line, or on the whole net, gives other totals than per rate. */
  const MIXED_LINES = [
    { ...LINE, quantity: 1, unitPrice: 0.13, taxRate: 19 },
    { ...LINE, quantity: 1, unitPrice: 0.13, taxRate: 19 },
    { ...LINE, quantity: 3, unitPrice: 33.35, taxRate: 7 },
  ];

  it('AC-685: sums the net per tax rate, takes the tax on each sum, and adds both to the gross', async () => {
    const res = await authPost(ownerToken, '/api/invoices', {
      projectId,
      taxMode: 'standard',
      lines: MIXED_LINES,
    });
    expect(res.statusCode).toBe(201);
    // 0.26 × 19 % = 0.0494; per line it would be 2 × 0.02.
    expect(res.json().totals).toEqual({
      perRate: [
        { taxRate: 7, netSubtotal: 100.05, taxAmount: 7 },
        { taxRate: 19, netSubtotal: 0.26, taxAmount: 0.05 },
      ],
      netGrandTotal: 100.31,
      taxGrandTotal: 7.05,
      grossGrandTotal: 107.36,
    });
  });

  it('AC-685: derives the totals again when only the lines or only the tax mode change', async () => {
    const created = await authPost(ownerToken, '/api/invoices', {
      projectId,
      taxMode: 'standard',
      lines: [LINE],
    });
    const url = `/api/invoices/${created.json().id as string}`;
    const totalsAfter = async (change: Record<string, unknown>): Promise<unknown> => {
      const res = await authPatch(ownerToken, url, {
        ...(await expectedVersion(ownerToken, url)),
        ...change,
      });
      expect(res.statusCode).toBe(200);
      return res.json().totals;
    };

    expect(await totalsAfter({ lines: [{ ...LINE, quantity: 2 }] })).toEqual({
      perRate: [{ taxRate: 19, netSubtotal: 200, taxAmount: 38 }],
      netGrandTotal: 200,
      taxGrandTotal: 38,
      grossGrandTotal: 238,
    });
    expect(await totalsAfter({ taxMode: 'reverse_charge' })).toEqual({
      perRate: [],
      netGrandTotal: 200,
      taxGrandTotal: 0,
      grossGrandTotal: 200,
    });
  });

  it.each([
    ['an empty description', { description: '' }],
    ['a description over 1000 characters', { description: 'd'.repeat(1001) }],
    ['a unit over 100 characters', { unit: 'u'.repeat(101) }],
    ['a quantity of 0', { quantity: 0 }],
    ['a negative quantity', { quantity: -1 }],
    ['a negative unit price', { unitPrice: -0.01 }],
    ['a unit price with 5 decimals', { unitPrice: 1.00001 }],
    ['a tax rate of 16 % under reverse charge', { taxRate: 16 }],
  ])('AC-686: refuses %s on create and on update, and changes nothing', async (_label, broken) => {
    const lines = [{ ...LINE, ...broken }];
    const draft = await authPost(ownerToken, '/api/invoices', {
      projectId,
      taxMode: 'reverse_charge',
      lines: [LINE],
    });
    expect(draft.statusCode).toBe(201);
    const url = `/api/invoices/${draft.json().id as string}`;
    const before = await countInvoices(projectId);

    const create = await authPost(ownerToken, '/api/invoices', {
      projectId,
      taxMode: 'reverse_charge',
      lines,
    });
    expect(create.statusCode).toBe(422);
    expect(create.json().code).toBe('VALIDATION_ERROR');
    expect(await countInvoices(projectId)).toBe(before);

    const update = await authPatch(ownerToken, url, {
      ...(await expectedVersion(ownerToken, url)),
      lines,
    });
    expect(update.statusCode).toBe(422);
    expect(update.json().code).toBe('VALIDATION_ERROR');
    expect((await authGet(ownerToken, url)).json()).toEqual(draft.json());
  });

  it('AC-686: accepts a line at every limit, and each tax rate a mode allows', async () => {
    const atLimit = {
      ...LINE,
      description: 'd'.repeat(1000),
      unit: 'u'.repeat(100),
      quantity: 0.001,
      unitPrice: 1.0001,
    };
    const rates = { standard: [7, 19], reverse_charge: [0, 7, 19] };
    for (const [taxMode, allowed] of Object.entries(rates)) {
      const res = await authPost(ownerToken, '/api/invoices', {
        projectId,
        taxMode,
        lines: [
          atLimit,
          ...allowed.map((taxRate) => ({ ...LINE, description: 'x', unitPrice: 0, taxRate })),
        ],
      });
      expect(res.statusCode).toBe(201);
    }
  });

  it('AC-686: takes 500 lines and refuses 501, on create and on update', async () => {
    const lines = (n: number): unknown[] => Array.from({ length: n }, () => LINE);
    const create = (n: number) =>
      authPost(ownerToken, '/api/invoices', { projectId, lines: lines(n) });
    expect((await create(501)).statusCode).toBe(422);
    const created = await create(500);
    expect(created.statusCode).toBe(201);

    const url = `/api/invoices/${created.json().id as string}`;
    const update = async (n: number) =>
      authPatch(ownerToken, url, {
        ...(await expectedVersion(ownerToken, url)),
        lines: lines(n),
      });
    expect((await update(501)).statusCode).toBe(422);
    expect((await update(500)).statusCode).toBe(200);
  });

  it('AC-686: POST rejects a client-supplied lineTotal and creates nothing', async () => {
    const before = await countInvoices(projectId);
    const res = await authPost(ownerToken, '/api/invoices', {
      projectId,
      taxMode: 'standard',
      lines: [TAMPERED_LINE],
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().details).toContainEqual(
      expect.objectContaining({ params: { additionalProperty: 'lineTotal' } }),
    );
    expect(await countInvoices(projectId)).toBe(before);
  });

  it('AC-686: POST rejects a line whose derived lineTotal overflows', async () => {
    const res = await authPost(ownerToken, '/api/invoices', {
      projectId,
      lines: [{ ...LINE, quantity: 1e200, unitPrice: 1e200 }],
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe('VALIDATION_ERROR');
  });

  it('AC-685: derives a line total from the decimal product', async () => {
    const res = await authPost(ownerToken, '/api/invoices', {
      projectId,
      lines: [{ ...LINE, quantity: 0.5, unitPrice: 2.01 }],
    });
    expect(res.statusCode).toBe(201);
    expect((await readStoredLines(res.json().id))[0]!.lineTotal).toBe(1.01);
  });

  it('AC-686: POST rejects a line whose gross total overflows', async () => {
    // Net 1.7e308 is still a double; net × 1.19 is not.
    const res = await authPost(ownerToken, '/api/invoices', {
      projectId,
      taxMode: 'standard',
      lines: [{ ...LINE, quantity: 1.7e154, unitPrice: 1e154 }],
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe('VALIDATION_ERROR');
  });

  // §5.15: `standard` excludes a 0 % rate (EN 16931 BR-S-05) — #544.
  it('AC-686: POST rejects a standard line at taxRate 0', async () => {
    const res = await authPost(ownerToken, '/api/invoices', {
      projectId,
      taxMode: 'standard',
      lines: [{ ...LINE, taxRate: 0 }],
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe('VALIDATION_ERROR');
  });

  it('AC-686: PATCH switching a draft with a 0 % line to standard is rejected; the draft is unchanged', async () => {
    const created = await authPost(ownerToken, '/api/invoices', {
      projectId,
      taxMode: 'reverse_charge',
      lines: [{ ...LINE, taxRate: 0 }],
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;
    const before = (await authGet(ownerToken, `/api/invoices/${id}`)).json();

    const res = await authPatch(ownerToken, `/api/invoices/${id}`, {
      ...(await expectedVersion(ownerToken, `/api/invoices/${id}`)),
      taxMode: 'standard',
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe('VALIDATION_ERROR');
    const after = (await authGet(ownerToken, `/api/invoices/${id}`)).json();
    expect(after.taxMode).toBe('reverse_charge');
    expect(after.version).toBe(before.version);
  });

  it('AC-686: PATCH setting a 0 % line on a standard draft is rejected', async () => {
    const created = await authPost(ownerToken, '/api/invoices', { projectId, taxMode: 'standard' });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;

    const res = await authPatch(ownerToken, `/api/invoices/${id}`, {
      ...(await expectedVersion(ownerToken, `/api/invoices/${id}`)),
      lines: [{ ...LINE, taxRate: 0 }],
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe('VALIDATION_ERROR');
  });

  it('AC-686: PATCH touching only performanceDate on a standard draft with a stored 0 % line is rejected', async () => {
    const created = await authPost(ownerToken, '/api/invoices', {
      projectId,
      taxMode: 'standard',
      lines: [LINE],
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;
    await withDb((db) =>
      db.execute(
        sql`UPDATE invoices SET lines = jsonb_set(lines, '{0,taxRate}', '0') WHERE id = ${id}`,
      ),
    );

    const res = await authPatch(ownerToken, `/api/invoices/${id}`, {
      ...(await expectedVersion(ownerToken, `/api/invoices/${id}`)),
      performanceDate: '2026-04-11',
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe('VALIDATION_ERROR');
  });

  it('AC-697: issue rejects a stored standard line at taxRate 0', async () => {
    const created = await authPost(ownerToken, '/api/invoices', {
      projectId,
      taxMode: 'standard',
      lines: [LINE],
      performanceDate: '2026-04-10',
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;

    await withDb((db) =>
      db.execute(
        sql`UPDATE invoices SET lines = jsonb_set(lines, '{0,taxRate}', '0') WHERE id = ${id}`,
      ),
    );

    const sequenceBefore = await readSequenceNextValue();
    const res = await authPost(ownerToken, `/api/invoices/${id}/issue`, {
      ...(await expectedVersion(ownerToken, `/api/invoices/${id}`)),
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().details.invalidFields).toEqual(['lines[0].taxRate']);
    expect(await readSequenceNextValue()).toBe(sequenceBefore);
  });

  it('AC-697: issue rejects a stored unitPrice with more than 4 decimals', async () => {
    const created = await authPost(ownerToken, '/api/invoices', {
      projectId,
      taxMode: 'standard',
      lines: [LINE],
      performanceDate: '2026-04-10',
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;

    // A restored draft: 10 × 1.00005 still derives lineTotal 10.00.
    await withDb((db) =>
      db.execute(
        sql`UPDATE invoices SET lines = jsonb_set(jsonb_set(lines, '{0,unitPrice}', '1.00005'), '{0,lineTotal}', '10') WHERE id = ${id}`,
      ),
    );

    const res = await authPost(ownerToken, `/api/invoices/${id}/issue`, {
      ...(await expectedVersion(ownerToken, `/api/invoices/${id}`)),
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().details.invalidFields).toEqual(['lines[0].unitPrice']);
  });

  it('AC-697: issue rejects stored lines whose totals overflow', async () => {
    const created = await authPost(ownerToken, '/api/invoices', {
      projectId,
      taxMode: 'standard',
      lines: [LINE, LINE],
      performanceDate: '2026-04-10',
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;

    // A restored draft: each line is consistent, their sum is not a double.
    const huge = { ...LINE, quantity: 1e154, unitPrice: 1e154, lineTotal: 1e308 };
    await withDb((db) =>
      db.execute(
        sql`UPDATE invoices SET lines = ${JSON.stringify([huge, huge])}::jsonb WHERE id = ${id}`,
      ),
    );

    const res = await authPost(ownerToken, `/api/invoices/${id}/issue`, {
      ...(await expectedVersion(ownerToken, `/api/invoices/${id}`)),
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().details.invalidFields).toEqual(['totals']);
  });

  it('AC-697: issue rejects a stored line without a numeric quantity', async () => {
    const created = await authPost(ownerToken, '/api/invoices', {
      projectId,
      taxMode: 'standard',
      lines: [LINE],
      performanceDate: '2026-04-10',
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;

    // A restored draft: no derived amount exists for a null quantity.
    await withDb((db) =>
      db.execute(
        sql`UPDATE invoices SET lines = jsonb_set(lines, '{0,quantity}', 'null') WHERE id = ${id}`,
      ),
    );

    const res = await authPost(ownerToken, `/api/invoices/${id}/issue`, {
      ...(await expectedVersion(ownerToken, `/api/invoices/${id}`)),
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().details.invalidFields).toEqual(['lines[0].quantity']);
  });

  it('AC-697: issue rejects a stored line without a numeric taxRate', async () => {
    const created = await authPost(ownerToken, '/api/invoices', {
      projectId,
      taxMode: 'standard',
      lines: [LINE],
      performanceDate: '2026-04-10',
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;

    await withDb((db) =>
      db.execute(
        sql`UPDATE invoices SET lines = jsonb_set(lines, '{0,taxRate}', 'null') WHERE id = ${id}`,
      ),
    );

    const res = await authPost(ownerToken, `/api/invoices/${id}/issue`, {
      ...(await expectedVersion(ownerToken, `/api/invoices/${id}`)),
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().details.invalidFields).toEqual(['lines[0].taxRate']);
  });

  it('AC-686: PATCH rejects a client-supplied lineTotal and changes nothing', async () => {
    const created = await authPost(ownerToken, '/api/invoices', { projectId, taxMode: 'standard' });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;

    const res = await authPatch(ownerToken, `/api/invoices/${id}`, {
      ...(await expectedVersion(ownerToken, `/api/invoices/${id}`)),
      lines: [TAMPERED_LINE],
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().details).toContainEqual(
      expect.objectContaining({ params: { additionalProperty: 'lineTotal' } }),
    );
    expect(await readStoredLines(id)).toEqual([]);
  });

  it('AC-697: issue rejects a stored line whose lineTotal breaks the equality, allocating no number', async () => {
    const profile = await authPut(ownerToken, '/api/company-profile', {
      ...(await expectedVersion(ownerToken, '/api/company-profile')),
      companyName: 'Test Maler GmbH',
      address: { street: 'Werkstr. 1', zip: '10115', city: 'Berlin' },
      taxId: '111/222/33333',
      ustId: 'DE123456789',
      defaultTaxMode: 'standard',
    });
    expect([200, 204]).toContain(profile.statusCode);

    const created = await authPost(ownerToken, '/api/invoices', {
      projectId,
      taxMode: 'standard',
      lines: [LINE],
      performanceDate: '2026-04-10',
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;

    // A row that predates server derivation, or a restored draft.
    await withDb((db) =>
      db.execute(
        sql`UPDATE invoices SET lines = jsonb_set(lines, '{0,lineTotal}', '1') WHERE id = ${id}`,
      ),
    );
    expect((await readStoredLines(id))[0]!.lineTotal).toBe(1);

    const sequenceBefore = await readSequenceNextValue();
    const res = await authPost(ownerToken, `/api/invoices/${id}/issue`, {
      ...(await expectedVersion(ownerToken, `/api/invoices/${id}`)),
    });

    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe('VALIDATION_ERROR');
    expect(await readSequenceNextValue()).toBe(sequenceBefore);
    const after = await authGet(ownerToken, `/api/invoices/${id}`);
    expect(after.json().status).toBe('draft');
    const audit = await withDb((db) =>
      db.execute(
        sql`SELECT COUNT(*)::int AS c FROM audit_log WHERE entity_type = 'invoice' AND entity_id = ${id} AND action = 'invoice:issue'`,
      ),
    );
    expect((audit.rows[0] as { c: number }).c).toBe(0);

    // Control: with the line repaired, the same draft issues — the 422
    // above came from the line, not from another precondition.
    await withDb((db) =>
      db.execute(
        sql`UPDATE invoices SET lines = jsonb_set(lines, '{0,lineTotal}', '1000') WHERE id = ${id}`,
      ),
    );
    const repaired = await authPost(ownerToken, `/api/invoices/${id}/issue`, {
      ...(await expectedVersion(ownerToken, `/api/invoices/${id}`)),
    });
    expect(repaired.statusCode).toBe(200);
  });
});
