/**
 * The rules of `src/test/invoiceRules.ts` against planted faults: a rule that
 * finds nothing proves nothing while nobody has seen it find something.
 */

import crypto from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  authPost,
  authPut,
  expectedVersion,
  getDb,
  login,
  seedProjectStatus,
  startApp,
  stopApp,
} from '../../test/api-helpers.js';
import { brokenInvoices } from '../../test/invoiceRules.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import type { Invoice } from '../../domain/invoice.js';

let token: string;
let customerId: string;

beforeAll(async () => {
  await startApp();
  token = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
  const profile = await authPut(token, '/api/company-profile', {
    ...(await expectedVersion(token, '/api/company-profile')),
    companyName: 'Test Maler GmbH',
    address: { street: 'Werkstr. 1', zip: '10115', city: 'Berlin' },
    taxId: '111/222/33333',
    ustId: 'DE123456789',
    defaultTaxMode: 'standard',
  });
  expect(profile.statusCode).toBe(200);
  const customer = await authPost(token, '/api/customers', {
    name: 'Kunde GmbH',
    address: { street: 'Kundenstr. 2', zip: '20095', city: 'Hamburg' },
    ustId: 'DE222222222',
  });
  expect(customer.statusCode).toBe(201);
  customerId = customer.json().id as string;
});

afterAll(async () => {
  await stopApp();
});

const line = (unitPrice: number, taxRate = 19, quantity = 1) => ({
  description: 'Anstrich Fassade',
  quantity,
  unit: 'pauschal',
  unitPrice,
  taxRate,
});

async function newProject(): Promise<string> {
  const res = await authPost(token, '/api/projects', {
    number: `RUL-${crypto.randomUUID().slice(0, 8)}`,
    title: 'Fassade',
    customerId,
  });
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}

async function issued(
  projectId: string,
  type: Invoice['type'],
  fields: Record<string, unknown>,
): Promise<Invoice> {
  await seedProjectStatus(projectId, type === 'abschlag' ? 'in_arbeit' : 'rechnung_faellig');
  const draft = await authPost(token, '/api/invoices', {
    projectId,
    type,
    performanceDate: '2026-04-10',
    ...fields,
  });
  expect(draft.statusCode, draft.body).toBe(201);
  const url = `/api/invoices/${draft.json().id}`;
  const res = await authPost(token, `${url}/issue`, await expectedVersion(token, url));
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as Invoice;
}

const cancel = async ({ id }: Invoice): Promise<void> => {
  const res = await authPost(token, `/api/invoices/${id}/cancel`, { reason: 'Test' });
  expect(res.statusCode, res.body).toBe(200);
};

/** What the rules find after `changes`, which the triggers would refuse; rolled back. */
async function brokenAfter(...changes: SQL[]): Promise<string[]> {
  let broken: string[] = [];
  const undo = new Error('undo');
  await getDb()
    .transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      for (const change of changes) {
        expect((await tx.execute(change)).rowCount, 'rows changed').not.toBe(0);
      }
      broken = await brokenInvoices(tx);
      throw undo;
    })
    .catch((err: unknown) => {
      if (err !== undo) throw err;
    });
  return broken;
}

describe('the rules for stored invoices (#419)', () => {
  let plain: string;
  let plainId: string;
  let cancelled: string;
  let storno: string;
  let year: number;

  beforeAll(async () => {
    const project = await newProject();
    const first = await issued(project, 'abschlag', { lines: [line(1000)] });
    plain = first.number!;
    plainId = first.id;
    year = Number(plain.slice(3, 7));
    const second = await issued(project, 'abschlag', { lines: [line(200)] });
    cancelled = second.number!;
    await cancel(second);
    const { rows } = await getDb().execute<{ number: string }>(
      sql`SELECT number FROM invoices WHERE cancellation_of = ${second.id}`,
    );
    storno = rows[0]!.number;
  });

  it('AC-685, AC-693, AC-694, AC-702, AC-703, AC-935: find nothing in the seeded invoices and in every kind the app issues', async () => {
    const project = await newProject();
    await issued(project, 'abschlag', { lines: [line(333.33, 19, 3), line(0.005, 7, 1)] });
    const final = await issued(project, 'final', {
      // Half cents, many decimals, both rates; the Storno has them below zero.
      lines: [line(1000.125), line(0.125, 7), line(12.3457, 7, 3.333), line(2.675, 19, 7)],
    });
    expect(final.deductions.length).toBeGreaterThan(0);
    await cancel(final);
    // Lines with a rate and no tax; a rate of 0 %.
    await issued(await newProject(), 'final', {
      taxMode: 'reverse_charge',
      lines: [line(100), line(50, 7), line(25, 0)],
    });
    await issued(await newProject(), 'final', { lines: [line(0)] });
    const draft = await authPost(token, '/api/invoices', {
      projectId: await newProject(),
      type: 'final',
      lines: [],
      performanceDate: '2026-04-10',
    });
    expect(draft.statusCode, draft.body).toBe(201);

    expect(await brokenInvoices(getDb())).toEqual([]);
  });

  const documentOf = (number: string) =>
    sql`(SELECT rendered_pdf_binary_descriptor_id FROM invoices WHERE number = ${number})`;

  it.each<[string, () => SQL]>([
    ['whose document is gone', () => sql`DELETE FROM attachments WHERE id = ${documentOf(plain)}`],
    [
      'whose document is hidden',
      () => sql`
        UPDATE attachments SET status = 'hidden', hidden_at = now() WHERE id = ${documentOf(plain)}`,
    ],
    [
      'that names no document',
      () => sql`
        UPDATE invoices SET rendered_pdf_binary_descriptor_id = NULL WHERE number = ${plain}`,
    ],
  ])('find an invoice %s', async (_, change) => {
    expect(await brokenAfter(change())).toEqual([`${plain} has no stored document`]);
  });

  it('find a gap in the numbers, inside the year and at its end', async () => {
    const { rows } = await getDb().execute<{ next: number }>(sql`
      SELECT next_value::int AS next FROM invoice_sequence WHERE kind = 'invoice' AND year = ${year}`);
    const last = `RE-${year}-${String(rows[0]!.next).padStart(4, '0')}`;

    expect(
      await brokenAfter(
        sql`DELETE FROM invoices WHERE number = ${plain}`,
        sql`UPDATE invoice_sequence SET next_value = next_value + 1
            WHERE kind = 'invoice' AND year = ${year}`,
        sql`INSERT INTO invoice_sequence (year, kind, next_value)
            VALUES (2019, 'storno', 2), (2018, 'invoice', 1)`,
      ),
    ).toEqual([
      `${plain} is missing below the counter`,
      `${last} is missing below the counter`,
      'ST-2019-0001 is missing below the counter',
    ]);
  });

  it('find a number the counter would give again, and one without a counter', async () => {
    const own = sql`kind = 'storno' AND year = ${year}`;
    const { rows } = await getDb().execute<{ last: string }>(
      sql`SELECT max(number) AS last FROM invoices WHERE number LIKE ${`ST-${year}-%`}`,
    );

    expect(
      await brokenAfter(sql`UPDATE invoice_sequence SET next_value = next_value - 1 WHERE ${own}`),
    ).toEqual([`${rows[0]!.last} is not below the counter`]);
    expect(await brokenAfter(sql`DELETE FROM invoice_sequence WHERE ${own}`)).toContainEqual(
      `${storno} is not below the counter`,
    );
  });

  const totals = (number: string, value: Record<string, number | null>) => sql`
    UPDATE invoices SET totals = totals || ${JSON.stringify(value)}::jsonb WHERE number = ${number}`;
  const plainSet = (change: SQL) => sql`UPDATE invoices SET ${change} WHERE number = ${plain}`;

  it.each<[string, () => SQL]>([
    [
      'a line that is not quantity × price, though the sums agree',
      () => plainSet(sql`lines = jsonb_set(lines, '{0,unitPrice}', '999.99')`),
    ],
    ['a further line without amounts', () => plainSet(sql`lines = lines || '[{}]'`)],
    ['no lines', () => plainSet(sql`lines = '[]'`)],
    [
      'a deduction that is not in the net amount, under reverse charge',
      () =>
        plainSet(sql`tax_mode = 'reverse_charge', deductions = '[{"perRate": [{"taxRate": 0, "net": 0.01}]}]',
          totals = '{"perRate": [], "netGrandTotal": 1000, "taxGrandTotal": 0, "grossGrandTotal": 1000}'`),
    ],
    [
      'a tax amount that is not that of its rates',
      () => totals(plain, { taxGrandTotal: 189.99, grossGrandTotal: 1189.99 }),
    ],
    [
      'a tax amount that does not fit its rate',
      () =>
        plainSet(sql`totals = totals || '{"perRate": [{"taxRate": 19, "netSubtotal": 1000, "taxAmount": 70}],
          "taxGrandTotal": 70, "grossGrandTotal": 1070}'`),
    ],
    [
      'an amount taxed at a rate that no line has',
      () =>
        plainSet(sql`totals = '{"perRate": [{"taxRate": 7, "netSubtotal": 1000, "taxAmount": 70}],
        "netGrandTotal": 1000, "taxGrandTotal": 70, "grossGrandTotal": 1070}'`),
    ],
    [
      'a rate listed twice, and its tax counted twice',
      () =>
        plainSet(sql`totals = '{"perRate": [{"taxRate": 19, "netSubtotal": 1000, "taxAmount": 190},
          {"taxRate": 19, "netSubtotal": 1000, "taxAmount": 190}],
          "netGrandTotal": 1000, "taxGrandTotal": 380, "grossGrandTotal": 1380}'`),
    ],
    ['tax under reverse charge', () => plainSet(sql`tax_mode = 'reverse_charge'`)],
    ['a wrong gross amount', () => totals(plain, { grossGrandTotal: 1190.01 })],
    ['no gross amount', () => totals(plain, { grossGrandTotal: null })],
    [
      'a net amount per rate that does not add up',
      () => plainSet(sql`totals = jsonb_set(totals, '{perRate,0,netSubtotal}', '999.99')`),
    ],
  ])('find an invoice with %s', async (_, change) => {
    expect(await brokenAfter(change())).toEqual([`${plain} has amounts that do not add up`]);
  });

  it('find a cancelled invoice without a Storno, with two, or with one over another amount', async () => {
    const expected = `${cancelled} is cancelled without exactly one Storno over its amount`;

    expect(
      await brokenAfter(
        sql`UPDATE invoices SET cancellation_of = ${plainId} WHERE number = ${storno}`,
      ),
    ).toEqual([expected, `${storno} is the Storno of an invoice that is not cancelled`]);
    expect(
      await brokenAfter(
        // Over 0, so the two still add up to the amount.
        sql`INSERT INTO invoices SELECT (jsonb_populate_record(i, jsonb_build_object(
              'id', gen_random_uuid(), 'number', 'ST-2017-0001',
              'lines', '[{"quantity": 1, "unitPrice": 0, "lineTotal": 0, "taxRate": 19}]'::jsonb,
              'totals', '{"perRate": [{"taxRate": 19, "netSubtotal": 0, "taxAmount": 0}], "netGrandTotal": 0, "taxGrandTotal": 0, "grossGrandTotal": 0}'::jsonb
            ))).* FROM invoices i WHERE number = ${storno}`,
        sql`INSERT INTO invoice_sequence (year, kind, next_value) VALUES (2017, 'storno', 2)`,
      ),
    ).toEqual([expected]);
    expect(
      await brokenAfter(totals(storno, { netGrandTotal: -200.01, grossGrandTotal: -238.01 })),
    ).toContainEqual(expected);
  });
});
