/**
 * API integration tests — Abschlagsrechnungen and the final invoice that
 * deducts them (verification.md §15.30). The deduction maths:
 * `invoiceDeductions.test.ts`; the document: `invoice-renderer-shape.test.ts`,
 * `factur-x-schematron.test.ts`.
 */

import crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { sql } from 'drizzle-orm';
import {
  startApp,
  stopApp,
  login,
  authGet,
  authPatch,
  authPost,
  authPut,
  expectedVersion,
  getDb,
  seedProjectStatus,
} from '../../test/api-helpers.js';
import { expectSoundInvoices } from '../../test/invoiceRules.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { createDatabase, type Database } from '../db/connection.js';
import { InvoiceRenderer, type RenderedInvoice } from '../services/InvoiceRenderer.js';
import { InvoiceIssueService } from '../services/InvoiceIssueService.js';
import { InvoiceCancelService } from '../services/InvoiceCancelService.js';
import { ProjectTransitionService } from '../services/ProjectTransitionService.js';
import { InvoiceBinaryService } from '../services/InvoiceBinaryService.js';
import { createStorageClientFromEnv } from '../storage/fromEnv.js';
import { getEnv } from '../config/env.js';
import { getInvoiceObjectLockDays } from '../config/index.js';
import type { ServiceLogger } from '../services/Logger.js';
import { STATE_KEYS, type WorkflowState } from '../../config/stateConfig.js';
import type { Invoice, InvoiceDeduction } from '../../domain/invoice.js';

/** The states of AC-941. */
const ABSCHLAG_STATES: readonly WorkflowState[] = ['beauftragt', 'geplant', 'in_arbeit', 'abnahme'];

const line = (net: number, taxRate = 19) => ({
  description: 'Anstrich Fassade',
  quantity: 1,
  unit: 'pauschal',
  unitPrice: net,
  taxRate,
});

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
  await expectSoundInvoices(getDb());
  await stopApp();
});

async function newProject(status: WorkflowState): Promise<string> {
  const res = await authPost(token, '/api/projects', {
    number: `ABS-${crypto.randomUUID().slice(0, 8)}`,
    title: 'Fassade',
    customerId,
  });
  expect(res.statusCode).toBe(201);
  const id = res.json().id as string;
  await seedProjectStatus(id, status);
  return id;
}

async function getInvoice(id: string): Promise<Invoice> {
  return (await authGet(token, `/api/invoices/${id}`)).json();
}

async function createDraft(
  projectId: string,
  type: Invoice['type'],
  fields: Record<string, unknown> = {},
): Promise<Invoice> {
  const res = await authPost(token, '/api/invoices', {
    projectId,
    type,
    lines: [line(1000)],
    performanceDate: '2026-04-10',
    ...fields,
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json();
}

async function save(id: string, fields: Record<string, unknown>) {
  const url = `/api/invoices/${id}`;
  return authPatch(token, url, { ...(await expectedVersion(token, url)), ...fields });
}

async function issue(id: string) {
  return authPost(
    token,
    `/api/invoices/${id}/issue`,
    await expectedVersion(token, `/api/invoices/${id}`),
  );
}

const cancel = (id: string) => authPost(token, `/api/invoices/${id}/cancel`, { reason: 'Test' });

/** An issued Abschlagsrechnung over 1,000 net, 1,190 gross, whatever state the project is in. */
async function issuedAbschlag(
  projectId: string,
  fields: Record<string, unknown> = {},
): Promise<Invoice> {
  const status = (await authGet(token, `/api/projects/${projectId}`)).json().status;
  await seedProjectStatus(projectId, 'in_arbeit');
  const issued = await issue((await createDraft(projectId, 'abschlag', fields)).id);
  expect(issued.statusCode, issued.body).toBe(200);
  await seedProjectStatus(projectId, status);
  return issued.json();
}

/** The text of the stored PDF, which is rendered from a copy of its own, not from the row. */
async function pdfText(id: string): Promise<string> {
  const pdf = await authGet(token, `/api/invoices/${id}/pdf`);
  expect(pdf.statusCode).toBe(200);
  const { extractText, getDocumentProxy } = await import('unpdf');
  const { text } = await extractText(await getDocumentProxy(new Uint8Array(pdf.rawPayload)), {
    mergePages: true,
  });
  return text;
}

const byNumber = (deductions: InvoiceDeduction[]) =>
  [...deductions].sort((a, b) => a.number.localeCompare(b.number));

/** All an issue or a cancellation could change. */
async function state(projectId: string): Promise<unknown> {
  const { rows } = await getDb().execute(sql`
    SELECT (SELECT status FROM projects WHERE id = ${projectId}) AS project,
           (SELECT json_agg(i ORDER BY i.id) FROM invoices i WHERE project_id = ${projectId}) AS invoices,
           (SELECT json_agg(s ORDER BY s.year, s.kind) FROM invoice_sequence s) AS numbers,
           (SELECT COUNT(*) FROM audit_log) AS audit`);
  return rows[0];
}

async function expectRefused(
  projectId: string,
  request: () => ReturnType<typeof issue>,
  statusCode: number,
  code: string,
): Promise<string> {
  const before = await state(projectId);
  const res = await request();
  expect(res.statusCode, res.body).toBe(statusCode);
  expect(res.json().code).toBe(code);
  expect(await state(projectId)).toEqual(before);
  return res.json().message as string;
}

describe('drafts', () => {
  it('AC-934: a final draft deducts what was entered, else what was billed, else 0 if cancelled', async () => {
    const projectId = await newProject('in_arbeit');
    const partlyPaid = await issuedAbschlag(projectId);
    const unmentioned = await issuedAbschlag(projectId, { lines: [line(500)] });
    const cancelled = await issuedAbschlag(projectId);
    expect((await cancel(cancelled.id)).statusCode).toBe(200);
    // Neither counts: a draft, and an Abschlagsrechnung of another project.
    await createDraft(projectId, 'abschlag');
    await issuedAbschlag(await newProject('in_arbeit'));

    const { id } = await createDraft(projectId, 'final', {
      lines: [line(5000)],
      deductions: [{ invoiceId: partlyPaid.id, cancelled: false, received: 900 }],
    });

    const shown = ({ id: invoiceId, number, issueDate }: Invoice) => ({
      invoiceId,
      number,
      issueDate,
    });
    const draft = await getInvoice(id);
    expect(byNumber(draft.deductions)).toEqual([
      {
        ...shown(partlyPaid),
        cancelled: false,
        received: 900,
        perRate: [{ taxRate: 19, net: 756.3 }],
      },
      {
        ...shown(unmentioned),
        cancelled: false,
        received: 595,
        perRate: [{ taxRate: 19, net: 500 }],
      },
      {
        ...shown(cancelled),
        cancelled: true,
        received: 0,
        perRate: [{ taxRate: 19, net: 0 }],
      },
    ]);
    // 5,000 − 756.30 − 500
    expect(draft.totals).toEqual({
      perRate: [{ taxRate: 19, netSubtotal: 3743.7, taxAmount: 711.3 }],
      netGrandTotal: 3743.7,
      taxGrandTotal: 711.3,
      grossGrandTotal: 4455,
    });
  });

  it('AC-934: a save takes the entered amounts, keeps the others and adds an Abschlagsrechnung issued since', async () => {
    const projectId = await newProject('in_arbeit');
    const first = await issuedAbschlag(projectId);
    const second = await issuedAbschlag(projectId);
    const { id } = await createDraft(projectId, 'final', {
      lines: [line(5000)],
      deductions: [
        { invoiceId: first.id, cancelled: false, received: 900 },
        { invoiceId: second.id, cancelled: false, received: 800 },
      ],
    });
    const third = await issuedAbschlag(projectId);
    const receivedAfter = async (fields: Record<string, unknown>) => {
      expect((await save(id, fields)).statusCode).toBe(200);
      return Object.fromEntries(
        (await getInvoice(id)).deductions.map((d) => [d.number, d.received]),
      );
    };

    expect(await receivedAfter({ performanceDate: '2026-05-01' })).toEqual({
      [first.number!]: 900,
      [second.number!]: 800,
      [third.number!]: 1190,
    });
    expect(
      await receivedAfter({
        deductions: [{ invoiceId: second.id, cancelled: false, received: 700.5 }],
      }),
    ).toEqual({ [first.number!]: 900, [second.number!]: 700.5, [third.number!]: 1190 });
  });

  it('AC-686: refuses a received amount outside its limits, and a deduction for another invoice, and changes nothing', async () => {
    const projectId = await newProject('in_arbeit');
    const { id: invoiceId } = await issuedAbschlag(projectId);
    const { id: foreignId } = await issuedAbschlag(await newProject('in_arbeit'));
    const final = await createDraft(projectId, 'final');
    const accepted = { invoiceId, cancelled: false, received: 1190 };
    expect((await save(final.id, { deductions: [accepted] })).statusCode).toBe(200);

    for (const broken of [
      { received: -0.01 },
      { received: 1190.01 },
      { received: 10.005 },
      { invoiceId: foreignId },
      { invoiceId: final.id },
    ]) {
      const deductions = [{ ...accepted, ...broken }];
      const refuse = (request: () => ReturnType<typeof issue>) =>
        expectRefused(projectId, request, 422, 'VALIDATION_ERROR');
      await refuse(() => save(final.id, { deductions }));
      await refuse(() =>
        authPost(token, '/api/invoices', { projectId, type: 'final', deductions }),
      );
    }
    const abschlag = await createDraft(projectId, 'abschlag');
    await expectRefused(
      projectId,
      () => save(abschlag.id, { deductions: [accepted] }),
      422,
      'VALIDATION_ERROR',
    );
  });

  it('AC-127: refuses a retried create only if it sends another received amount', async () => {
    const projectId = await newProject('in_arbeit');
    const { id: invoiceId } = await issuedAbschlag(projectId);
    // Issued after the form opened: stored with the draft, but never sent.
    await issuedAbschlag(projectId);
    const create = (received: number) =>
      authPost(token, '/api/invoices', {
        id: draftId,
        projectId,
        type: 'final',
        deductions: [{ invoiceId, cancelled: false, received }],
      });
    const draftId = crypto.randomUUID();
    expect((await create(900)).statusCode).toBe(201);
    expect((await create(900)).statusCode).toBe(201);
    await expectRefused(projectId, () => create(800), 409, 'IDEMPOTENCY_CONFLICT');
  });
});

describe('issuing an Abschlagsrechnung', () => {
  it.each(ABSCHLAG_STATES)('AC-933, AC-939: leaves its project in %s', async (status) => {
    const projectId = await newProject(status);
    const { id } = await createDraft(projectId, 'abschlag');
    expect((await issue(id)).statusCode).toBe(200);
    expect((await authGet(token, `/api/projects/${projectId}`)).json().status).toBe(status);
  });

  it.each(STATE_KEYS.filter((s) => !ABSCHLAG_STATES.includes(s)))(
    'AC-941: is refused while its project is in %s',
    async (status) => {
      const projectId = await newProject(status);
      const { id } = await createDraft(projectId, 'abschlag');
      await expectRefused(projectId, () => issue(id), 409, 'INVOICE_PROJECT_STATE');
    },
  );

  it('AC-697: needs no performance date', async () => {
    const { id } = await createDraft(await newProject('in_arbeit'), 'abschlag', {
      performanceDate: null,
    });
    expect((await issue(id)).statusCode).toBe(200);
    expect(await getInvoice(id)).toMatchObject({ status: 'issued', performanceDate: null });
  });
});

describe('issuing a final invoice with deductions', () => {
  /** A project ready for its final invoice, with one Abschlagsrechnung. */
  async function billed(fields: Record<string, unknown> = {}) {
    const projectId = await newProject('rechnung_faellig');
    return { projectId, abschlag: await issuedAbschlag(projectId, fields) };
  }
  const deduct = (abschlag: Invoice, received: number, cancelled = false) => ({
    deductions: [{ invoiceId: abschlag.id, cancelled, received }],
  });

  it('AC-691, AC-693: the issued invoice and its PDF keep the deductions of its draft', async () => {
    const { projectId, abschlag } = await billed();
    const draft = await createDraft(projectId, 'final', {
      lines: [line(5000)],
      ...deduct(abschlag, 900),
    });
    expect((await issue(draft.id)).statusCode).toBe(200);
    const { deductions, totals, status } = await getInvoice(draft.id);
    expect({ deductions, totals, status }).toEqual({
      deductions: draft.deductions,
      totals: draft.totals,
      status: 'issued',
    });
    expect(totals.grossGrandTotal).toBe(5050);
    expect(await pdfText(draft.id)).toContain(`abzgl. Abschlagsrechnung ${abschlag.number}`);
  });

  it('AC-942: is refused while an Abschlagsrechnung is missing, and issued once the draft is saved again', async () => {
    const projectId = await newProject('rechnung_faellig');
    const { id } = await createDraft(projectId, 'final');
    await issuedAbschlag(projectId);

    const message = await expectRefused(projectId, () => issue(id), 409, 'CONFLICT');
    expect(message).toMatch(/Abschlagsrechnung/);

    expect((await save(id, { lines: [line(5000)] })).statusCode).toBe(200);
    expect((await issue(id)).statusCode).toBe(200);
  });

  it.each<[string, 'form' | 'date' | null]>([
    ['with no save since', null],
    ['with a save from a form opened before it', 'form'],
    ['with a save that sends no deductions', 'date'],
  ])(
    'AC-942: is refused after a cancellation %s, and issued once the user has seen it',
    async (_case, saved) => {
      const { projectId, abschlag } = await billed();
      const shownAsIssued = deduct(abschlag, 900);
      const { id } = await createDraft(projectId, 'final', {
        lines: [line(5000)],
        ...shownAsIssued,
      });
      expect((await cancel(abschlag.id)).statusCode).toBe(200);
      if (saved) {
        const sent = saved === 'form' ? shownAsIssued : { performanceDate: '2026-05-01' };
        expect((await save(id, sent)).statusCode).toBe(200);
      }

      const message = await expectRefused(projectId, () => issue(id), 409, 'CONFLICT');
      expect(message).toMatch(/Abschlagsrechnung/);

      // Money received on a cancelled one is still deducted.
      expect((await save(id, deduct(abschlag, 900, true))).statusCode).toBe(200);
      const issued = await issue(id);
      expect(issued.statusCode).toBe(200);
      expect(issued.json().totals.grossGrandTotal).toBe(5050);
    },
  );

  it('AC-943: is refused for an Abschlagsrechnung of another tax mode, naming it, unless nothing was received', async () => {
    const { projectId, abschlag } = await billed();
    const { id } = await createDraft(projectId, 'final', {
      taxMode: 'reverse_charge',
      lines: [line(5000)],
      ...deduct(abschlag, 0.01),
    });
    const message = await expectRefused(projectId, () => issue(id), 422, 'VALIDATION_ERROR');
    expect(message).toContain(abschlag.number);

    expect((await save(id, deduct(abschlag, 0))).statusCode).toBe(200);
    expect((await issue(id)).statusCode).toBe(200);
  });

  it('AC-944: is refused below 0, saying so, and issued at 0', async () => {
    const { projectId, abschlag } = await billed();
    const { id } = await createDraft(projectId, 'final', {
      lines: [line(999.99)],
      ...deduct(abschlag, 1190),
    });
    const message = await expectRefused(projectId, () => issue(id), 422, 'VALIDATION_ERROR');
    expect(message).toMatch(/unter 0|negativ/i);

    expect((await save(id, { lines: [line(1000)] })).statusCode).toBe(200);
    const issued = await issue(id);
    expect(issued.statusCode).toBe(200);
    expect(issued.json().totals.grossGrandTotal).toBe(0);
  });
});

describe('cancelling', () => {
  async function finalOver(received: number) {
    const projectId = await newProject('rechnung_faellig');
    const abschlag = await issuedAbschlag(projectId);
    const { id } = await createDraft(projectId, 'final', {
      lines: [line(5000)],
      deductions: [{ invoiceId: abschlag.id, cancelled: false, received }],
    });
    const issued = await issue(id);
    expect(issued.statusCode, issued.body).toBe(200);
    return { projectId, abschlag, final: issued.json() as Invoice };
  }

  it("AC-945: the Storno of a final invoice has its original's deductions, their net amounts negated", async () => {
    const { abschlag, final } = await finalOver(900);
    const res = await cancel(final.id);
    expect(res.statusCode).toBe(200);
    const storno = await getInvoice(res.json().storno.id);
    expect(storno.deductions).toEqual([
      {
        invoiceId: abschlag.id,
        number: abschlag.number,
        issueDate: abschlag.issueDate,
        cancelled: false,
        received: 900,
        perRate: [{ taxRate: 19, net: -756.3 }],
      },
    ]);
    expect(await pdfText(storno.id)).toContain(`abzgl. Abschlagsrechnung ${abschlag.number}`);
  });

  it('AC-693: an Abschlagsrechnung and its Storno are of its type, in the row and in the PDF (data-model.md §5.15)', async () => {
    const abschlag = await issuedAbschlag(await newProject('in_arbeit'));
    const res = await cancel(abschlag.id);
    expect(res.statusCode).toBe(200);
    expect(await getInvoice(res.json().storno.id)).toMatchObject({
      type: 'abschlag',
      deductions: [],
    });
    for (const id of [abschlag.id, res.json().storno.id]) {
      expect(await pdfText(id)).toContain('Voraussichtliches Leistungsdatum');
    }
  });

  it('AC-946: an Abschlagsrechnung stays while an issued final invoice deducts it, which the refusal names', async () => {
    const { projectId, abschlag, final } = await finalOver(900);
    const message = await expectRefused(projectId, () => cancel(abschlag.id), 409, 'CONFLICT');
    expect(message).toContain(final.number);

    expect((await cancel(final.id)).statusCode).toBe(200);
    expect((await cancel(abschlag.id)).statusCode).toBe(200);
  });

  it('AC-946: an Abschlagsrechnung deducted with 0 can be cancelled', async () => {
    const { abschlag } = await finalOver(0);
    expect((await cancel(abschlag.id)).statusCode).toBe(200);
  });
});

/**
 * Two services on their own connections. The second acts while the first
 * renders: it finishes, or it waits for a lock of the first.
 */
describe('AC-942: at the same moment', () => {
  const noopLog: ServiceLogger = { info: () => undefined, error: () => undefined };
  let connA: ReturnType<typeof createDatabase>;
  let connB: ReturnType<typeof createDatabase>;
  let ownerId: string;

  beforeAll(async () => {
    connA = createDatabase();
    connB = createDatabase();
    const { rows } = await getDb().execute(
      sql`SELECT id FROM users WHERE username = ${SEED_USERS.owner.username}`,
    );
    ownerId = (rows[0] as { id: string }).id;
  });

  afterAll(async () => {
    await connA.pool.end();
    await connB.pool.end();
  });

  function binary(db: Database): InvoiceBinaryService {
    const env = getEnv();
    return new InvoiceBinaryService(db, {
      storage: createStorageClientFromEnv(env),
      binaryAgeRecipient: env.BINARY_AGE_RECIPIENT!,
      binaryAgeIdentityPath: env.BINARY_AGE_IDENTITY_PATH!,
      invoiceObjectLockDays: getInvoiceObjectLockDays(),
    });
  }

  async function finishedOrBlocked(action: Promise<unknown>): Promise<void> {
    let finished = false;
    void action.then(
      () => (finished = true),
      () => (finished = true),
    );
    await expect
      .poll(
        async () => {
          if (finished) return true;
          const { rows } = await getDb().execute(sql`
            SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`);
          return rows.length > 0;
        },
        { timeout: 3_000, interval: 20 },
      )
      .toBe(true);
  }

  const settled = (action: Promise<unknown>): Promise<unknown> =>
    action.then(
      () => null,
      (err: unknown) => err,
    );

  /** `meanwhile` starts while `first` renders. One goes through, the other is refused as a conflict. */
  async function expectOneRefused(
    first: (renderer: InvoiceRenderer) => Promise<unknown>,
    meanwhile: () => Promise<unknown>,
  ): Promise<void> {
    let second: Promise<unknown> | undefined;
    class RenderWithCompany extends InvoiceRenderer {
      async render(input: Parameters<InvoiceRenderer['render']>[0]): Promise<RenderedInvoice> {
        second = meanwhile();
        await finishedOrBlocked(second);
        return super.render(input);
      }
    }
    const errors = [await settled(first(new RenderWithCompany()))];
    if (!second) throw new Error('the first action never rendered', { cause: errors[0] });
    errors.push(await settled(second));
    const refused = errors.filter((err) => err !== null);
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ statusCode: 409 });
  }

  const issueOn = ({ db }: typeof connA, draft: Invoice, renderer?: InvoiceRenderer) =>
    new InvoiceIssueService(db, binary(db), renderer).issueDraft(
      draft.id,
      draft.version,
      ownerId,
      noopLog,
    );
  const cancelOn = ({ db }: typeof connA, invoice: Invoice, renderer?: InvoiceRenderer) =>
    new InvoiceCancelService(db, binary(db), renderer).cancel(
      invoice.id,
      { reason: 'Test' },
      ownerId,
      noopLog,
    );

  // Either may render first: a check without a lock passes one order.
  it.each(['issue', 'cancellation'])(
    'a final invoice is not issued with an Abschlagsrechnung that is being cancelled, the %s first',
    async (first) => {
      const projectId = await newProject('rechnung_faellig');
      const abschlag = await issuedAbschlag(projectId);
      const final = await createDraft(projectId, 'final', { lines: [line(5000)] });
      if (first === 'issue') {
        await expectOneRefused(
          (renderer) => issueOn(connA, final, renderer),
          () => cancelOn(connB, abschlag),
        );
      } else {
        await expectOneRefused(
          (renderer) => cancelOn(connA, abschlag, renderer),
          () => issueOn(connB, final),
        );
      }
    },
  );

  it('a final invoice is not issued without an Abschlagsrechnung that is being issued', async () => {
    const projectId = await newProject('abnahme');
    const final = await createDraft(projectId, 'final', { lines: [line(5000)] });
    const abschlag = await createDraft(projectId, 'abschlag');
    await expectOneRefused(
      (renderer) => issueOn(connA, abschlag, renderer),
      async () => {
        await new ProjectTransitionService(connB.db).transitionForward(
          projectId,
          ownerId,
          'abnahme',
          noopLog,
        );
        await issueOn(connB, final);
      },
    );
  });

  it('an Abschlagsrechnung waits for its project, whose state is being changed', async () => {
    const projectId = await newProject('abnahme');
    const abschlag = await createDraft(projectId, 'abschlag');
    const outcome = await connB.db.transaction(async (tx) => {
      await tx.execute(
        sql`UPDATE projects SET status = 'rechnung_faellig' WHERE id = ${projectId}`,
      );
      const issuing = settled(issueOn(connA, abschlag));
      await finishedOrBlocked(issuing);
      return { issuing };
    });
    expect(await outcome.issuing).toMatchObject({ statusCode: 409 });
  });
});
