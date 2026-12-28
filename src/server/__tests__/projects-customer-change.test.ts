/**
 * API integration tests: changing a project's customer (#1510) — what it
 * stores and refuses, how the project's drafts follow, and races with a draft
 * being created or issued. How a customer edit reaches drafts, with the same
 * field rule in detail: invoices-customer-correction.test.ts.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import {
  startApp,
  stopApp,
  login,
  authGet,
  authPost,
  authPut,
  authPatch,
  authDelete,
  expectedVersion,
  seedProjectStatus,
} from '../../test/api-helpers.js';
import { waitForBlocked, withHolder } from '../../test/heldTransaction.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { createDatabase } from '../db/connection.js';
import { subscribe, unsubscribe } from '../sse/bus.js';

const WRONG = {
  name: 'Falsch GmbH',
  address: { street: 'Altweg 1', zip: '10115', city: 'Berlin' },
  ustId: 'DE111111111',
};
const RIGHT = {
  name: 'Richtig GmbH',
  address: { street: 'Neuweg 2', zip: '20095', city: 'Hamburg' },
  ustId: 'DE222222222',
};
const LINE = { description: 'Fassade', quantity: 1, unit: 'pauschal', unitPrice: 100, taxRate: 19 };
const NO_SUCH_CUSTOMER = '00000000-0000-4000-8000-000000000000';

const { pool } = createDatabase();
let ownerToken: string;

interface Draft {
  id: string;
  version: number;
  recipient: Record<string, unknown>;
}

async function mintCustomer(fields: typeof WRONG): Promise<string> {
  const res = await authPost(ownerToken, '/api/customers', fields);
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id;
}

async function mintProject(
  customerId: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const res = await authPost(ownerToken, '/api/projects', {
    number: `KW-${crypto.randomUUID().slice(0, 8)}`,
    title: 'Kundenwechsel',
    customerId,
    ...extra,
  });
  expect(res.statusCode, res.body).toBe(201);
  const id = res.json().id as string;
  await seedProjectStatus(id, 'rechnung_faellig');
  return id;
}

/** A project of the wrong customer, and the right one. */
async function mint() {
  const wrong = await mintCustomer(WRONG);
  return { wrong, right: await mintCustomer(RIGHT), projectId: await mintProject(wrong) };
}

async function saveDraft(projectId: string, extra: Record<string, unknown> = {}): Promise<Draft> {
  const res = await authPost(ownerToken, '/api/invoices', {
    projectId,
    performanceDate: '2026-04-10',
    lines: [LINE],
    ...extra,
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json();
}

const change = (projectId: string, customerId: string) =>
  authPatch(ownerToken, `/api/projects/${projectId}`, { customerId });

async function changeOk(projectId: string, customerId: string): Promise<void> {
  const res = await change(projectId, customerId);
  expect(res.statusCode, res.body).toBe(200);
}

const issue = ({ id, version }: Draft) =>
  authPost(ownerToken, `/api/invoices/${id}/issue`, { expectedVersion: version });

async function read<T>(url: string): Promise<T> {
  const res = await authGet(ownerToken, url);
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
}
const readInvoice = (id: string) => read<Draft>(`/api/invoices/${id}`);
const customerOf = async (projectId: string) =>
  (await read<{ customerId: string }>(`/api/projects/${projectId}`)).customerId;

async function auditPayloads(entityId: string) {
  const { rows } = await pool.query(
    `SELECT payload FROM audit_log WHERE entity_id = $1 AND action = 'update'`,
    [entityId],
  );
  return rows.map((row: { payload: unknown }) => row.payload);
}

/** `first` and then `second` start and wait, until the held drafts are released. */
async function inTurn<A, B>(
  held: Draft[],
  first: () => Promise<A>,
  second: () => Promise<B>,
): Promise<[A, B]> {
  return withHolder(
    pool,
    async (holder) => {
      await holder.query('SELECT 1 FROM invoices WHERE id = ANY($1) FOR UPDATE', [
        held.map((draft) => draft.id),
      ]);
    },
    async () => {
      const leading = first();
      await waitForBlocked(pool, 1);
      return Promise.all([leading, second()]);
    },
    { blocked: 2 },
  );
}

/** While `run` runs, the `nth` update of one of these drafts fails. */
async function withFailingDraftUpdate<T>(
  nth: number,
  drafts: Draft[],
  run: () => Promise<T>,
): Promise<T> {
  await pool.query(`
    CREATE SEQUENCE test_fail_draft_update_seq;
    CREATE FUNCTION test_fail_draft_update() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF nextval('test_fail_draft_update_seq') = ${nth} THEN
        RAISE EXCEPTION 'forced draft update failure';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER test_fail_draft_update BEFORE UPDATE ON invoices
    FOR EACH ROW WHEN (NEW.id IN (${drafts.map((d) => `'${d.id}'`).join(', ')}))
    EXECUTE FUNCTION test_fail_draft_update();
  `);
  try {
    return await run();
  } finally {
    await pool.query(`
      DROP TRIGGER test_fail_draft_update ON invoices;
      DROP FUNCTION test_fail_draft_update();
      DROP SEQUENCE test_fail_draft_update_seq;
    `);
  }
}

describe("changing a project's customer", () => {
  const sseChunks: string[] = [];
  const conn = { write: (chunk: string) => void sseChunks.push(chunk) };
  const events = (name: string) =>
    sseChunks
      .join('')
      .split('\n')
      .filter((line) => line === `event: ${name}`).length;

  beforeAll(async () => {
    await startApp();
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    const profile = await authPut(ownerToken, '/api/company-profile', {
      ...(await expectedVersion(ownerToken, '/api/company-profile')),
      companyName: 'Test Maler GmbH',
      address: { street: 'Werkstr. 1', zip: '10115', city: 'Berlin' },
      taxId: '111/222/33333',
      ustId: 'DE123456789',
      iban: 'DE89370400440532013000',
      accentColor: '#f60',
      footerText: 'Vielen Dank für Ihren Auftrag.',
      defaultTaxMode: 'standard',
    });
    expect([200, 204]).toContain(profile.statusCode);
  });

  afterAll(async () => {
    await stopApp();
    await pool.end();
  });

  beforeEach(() => {
    sseChunks.length = 0;
    subscribe(conn);
  });

  afterEach(() => {
    unsubscribe(conn);
  });

  it('AC-887: stores it for this project, whose other values stay, as do other projects and both customers', async () => {
    const { wrong, right } = await mint();
    const siteAddress = { street: 'Baustellenweg 3', zip: '50667', city: 'Köln' };
    const projectId = await mintProject(wrong, { siteAddress });
    const project = await read<object>(`/api/projects/${projectId}`);
    expect(project).toMatchObject({ siteAddress });
    const urls = [
      `/api/projects/${await mintProject(wrong)}`,
      `/api/customers/${wrong}`,
      `/api/customers/${right}`,
    ];
    const before = await Promise.all(urls.map((url) => read(url)));

    await changeOk(projectId, right);

    expect(await read(`/api/projects/${projectId}`)).toEqual({
      ...project,
      customerId: right,
      customer: expect.objectContaining({ id: right, ...RIGHT }),
      updatedAt: expect.any(String),
    });
    expect(await Promise.all(urls.map((url) => read(url)))).toEqual(before);
  });

  it('AC-630, AC-833: records both customers by name and tells the open views', async () => {
    const { wrong, right, projectId } = await mint();
    sseChunks.length = 0;

    await changeOk(projectId, right);

    expect(await auditPayloads(projectId)).toEqual([
      {
        before: { customerId: wrong, customerName: WRONG.name },
        after: { customerId: right, customerName: RIGHT.name },
      },
    ]);
    expect(events('project_changed')).toBe(1);
  });

  it('AC-623: the customer the project already has is no change, also with an issued invoice', async () => {
    const { wrong, projectId } = await mint();
    expect((await issue(await saveDraft(projectId))).statusCode).toBe(200);

    // A client may write an id in upper case.
    await changeOk(projectId, wrong.toUpperCase());

    expect(await auditPayloads(projectId)).toEqual([]);
  });

  it('AC-890: a create or edit naming an unknown customer is refused and changes nothing', async () => {
    const { wrong, projectId } = await mint();
    const number = `KW-${crypto.randomUUID().slice(0, 8)}`;

    const edited = await change(projectId, NO_SUCH_CUSTOMER);
    const created = await authPost(ownerToken, '/api/projects', {
      number,
      title: 'Ohne Kunde',
      customerId: NO_SUCH_CUSTOMER,
    });

    for (const res of [edited, created]) {
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json().code).toBe('VALIDATION_ERROR');
    }
    expect(await customerOf(projectId)).toBe(wrong);
    expect(
      (await read<{ data: unknown[] }>(`/api/projects?search=${number}&includeArchived=true`)).data,
    ).toEqual([]);
  });

  it('AC-826: an archived project is refused as not found and keeps its customer', async () => {
    const { wrong, right, projectId } = await mint();
    expect((await authDelete(ownerToken, `/api/projects/${projectId}`)).statusCode).toBe(200);

    const res = await change(projectId, right);

    expect(res.statusCode, res.body).toBe(404);
    expect(await customerOf(projectId)).toBe(wrong);
  });

  describe('AC-889: the drafts of the project follow', () => {
    it("field by field, an override stays; drafts of the customer's other projects stay", async () => {
      const { wrong, right, projectId } = await mint();
      const plain = await saveDraft(projectId);
      const override = { name: 'Abweichend AG' };
      const partly = await saveDraft(projectId, { recipient: override });
      const elsewhere = await saveDraft(await mintProject(wrong));
      sseChunks.length = 0;

      await changeOk(projectId, right);

      const changed = { updatedAt: expect.any(String), version: 2 };
      expect(await readInvoice(plain.id)).toEqual({ ...plain, ...changed, recipient: RIGHT });
      expect(await readInvoice(partly.id)).toEqual({
        ...partly,
        ...changed,
        recipient: { ...RIGHT, ...override },
      });
      expect(await auditPayloads(plain.id)).toEqual([
        { before: { recipient: WRONG }, after: { recipient: RIGHT } },
      ]);
      expect(events('invoice_changed')).toBe(1);
      expect(await readInvoice(elsewhere.id)).toEqual(elsewhere);
    });

    it('AC-99: a failing draft write refuses the change and leaves everything as it was', async () => {
      const { wrong, right, projectId } = await mint();
      const drafts = [await saveDraft(projectId), await saveDraft(projectId)];
      sseChunks.length = 0;

      const res = await withFailingDraftUpdate(2, drafts, () => change(projectId, right));

      expect(res.statusCode, res.body).toBeGreaterThanOrEqual(500);
      expect(await customerOf(projectId)).toBe(wrong);
      for (const draft of drafts) expect(await readInvoice(draft.id)).toEqual(draft);
      expect(await auditPayloads(projectId)).toEqual([]);
      expect(events('invoice_changed')).toBe(0);
    });
  });

  it('AC-888: refused while an issued invoice stands, allowed once it is cancelled', async () => {
    const { wrong, right, projectId } = await mint();
    const issued = await saveDraft(projectId);
    const draft = await saveDraft(projectId);
    expect((await issue(issued)).statusCode).toBe(200);

    const refused = await change(projectId, right);

    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json().code).toBe('CONFLICT');
    expect(refused.json().message).toMatch(/Rechnung.*ausgestellt.*stornieren/is);
    expect(await customerOf(projectId)).toBe(wrong);
    expect(await readInvoice(draft.id)).toEqual(draft);

    const cancelled = await authPost(ownerToken, `/api/invoices/${issued.id}/cancel`, {});
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    await changeOk(projectId, right);

    expect(await customerOf(projectId)).toBe(right);
    // Frozen: the cancelled invoice and its Storno still name the wrong customer.
    expect((await readInvoice(issued.id)).recipient).toEqual(WRONG);
    expect((await readInvoice(cancelled.json().storno.id)).recipient).toEqual(WRONG);
  });

  describe('AC-545: a draft created while the change runs', () => {
    it("holds the new customer's values if the change commits", async () => {
      const { right, projectId } = await mint();
      const held = await saveDraft(projectId);

      const [changed, created] = await inTurn(
        [held],
        // The lock must not depend on how the client writes the id.
        () => change(projectId.toUpperCase(), right),
        () => saveDraft(projectId),
      );

      expect(changed.statusCode, changed.body).toBe(200);
      expect((await readInvoice(created.id)).recipient).toEqual(RIGHT);
    });

    it("holds the prior customer's values if the change rolls back", async () => {
      const { right, projectId } = await mint();
      const held = await saveDraft(projectId);

      const [changed, created] = await withFailingDraftUpdate(1, [held], () =>
        inTurn(
          [held],
          () => change(projectId, right),
          () => saveDraft(projectId),
        ),
      );

      expect(changed.statusCode, changed.body).toBeGreaterThanOrEqual(500);
      expect((await readInvoice(created.id)).recipient).toEqual(WRONG);
    });
  });

  it('AC-889: a draft whose creation is not committed yet follows too', async () => {
    const { wrong, right, projectId } = await mint();

    const [created, changed] = await withHolder(
      pool,
      async (holder) => {
        await holder.query('SELECT 1 FROM customers WHERE id = $1 FOR UPDATE', [wrong]);
      },
      async () => {
        const creating = saveDraft(projectId);
        await waitForBlocked(pool, 1);
        return Promise.all([creating, change(projectId, right)]);
      },
      { blocked: 2 },
    );

    expect(changed.statusCode, changed.body).toBe(200);
    expect((await readInvoice(created.id)).recipient).toEqual(RIGHT);
  });

  describe('AC-889: another change of the same data at the same moment', () => {
    const rename = async (id: string, name: string) =>
      authPatch(ownerToken, `/api/customers/${id}`, {
        ...(await expectedVersion(ownerToken, `/api/customers/${id}`)),
        name,
      });

    it("the new customer is edited: the draft holds the edited customer's values", async () => {
      const { right, projectId } = await mint();
      const draft = await saveDraft(projectId);
      // For the edit to wait on, its new values not yet committed.
      const elsewhere = await saveDraft(await mintProject(right));

      const [edited, changed] = await inTurn(
        [draft, elsewhere],
        () => rename(right, 'Umbenannt GmbH'),
        () => change(projectId, right),
      );

      expect([edited.statusCode, changed.statusCode]).toEqual([200, 200]);
      expect(await customerOf(projectId)).toBe(right);
      expect((await readInvoice(draft.id)).recipient).toEqual({ ...RIGHT, name: 'Umbenannt GmbH' });
    });

    it('the previous customer is edited: the draft keeps none of its values', async () => {
      const { wrong, right, projectId } = await mint();
      const draft = await saveDraft(projectId);

      const [edited, changed] = await inTurn(
        [draft],
        () => rename(wrong, 'Umbenannt GmbH'),
        () => change(projectId, right),
      );

      expect([edited.statusCode, changed.statusCode]).toEqual([200, 200]);
      expect(await customerOf(projectId)).toBe(right);
      expect((await readInvoice(draft.id)).recipient).toEqual(RIGHT);
    });

    it('two changes: project and draft end on the same customer', async () => {
      const { right, projectId } = await mint();
      const third = { ...RIGHT, name: 'Dritte GmbH', ustId: 'DE333333333' };
      const thirdId = await mintCustomer(third);
      const draft = await saveDraft(projectId);

      const changes = await inTurn(
        [draft],
        () => change(projectId, right),
        () => change(projectId, thirdId),
      );

      expect(changes.map((res) => res.statusCode)).toEqual([200, 200]);
      expect(await customerOf(projectId)).toBe(thirdId);
      expect((await readInvoice(draft.id)).recipient).toEqual(third);
    });
  });

  describe('AC-546: a draft issued at the same moment', () => {
    /** Both wait for the held draft, `first` ahead of the other. */
    async function race(first: 'issue' | 'change') {
      const { right, projectId } = await mint();
      const draft = await saveDraft(projectId);
      const run = { issue: () => issue(draft), change: () => change(projectId, right) };
      const second = first === 'issue' ? 'change' : 'issue';
      const results = await inTurn([draft], run[first], run[second]);
      const [issued, changed] = first === 'issue' ? results : results.reverse();
      return {
        issue: issued!,
        change: changed!,
        invoice: await readInvoice(draft.id),
        customer: (await customerOf(projectId)) === right ? RIGHT : WRONG,
      };
    }

    it('issued first: the invoice keeps its recipient and the change is refused (AC-888)', async () => {
      const outcome = await race('issue');

      expect(outcome.issue.statusCode, outcome.issue.body).toBe(200);
      expect(outcome.change.statusCode, outcome.change.body).toBe(409);
      expect(outcome.invoice).toMatchObject({ status: 'issued', recipient: WRONG });
      expect(outcome.customer).toBe(WRONG);
    });

    it('changed first: issuing the draft as it was before is refused', async () => {
      const outcome = await race('change');

      expect(outcome.change.statusCode, outcome.change.body).toBe(200);
      expect(outcome.issue.json().code).toBe('VERSION_CONFLICT');
      expect(outcome.invoice).toMatchObject({ status: 'draft', recipient: RIGHT });
      expect(outcome.customer).toBe(RIGHT);
    });
  });
});
