/**
 * Integration tests: a create carrying a client-supplied id.
 *
 * AC-811: a create retried after its response was lost stores the record
 * once and reports it as created — one table over the five create
 * endpoints (customer, project, project message, invoice draft, notification
 * rule), each
 * sent twice in a row and twice at once, since the replay is wired per
 * entity (`createIdempotent` plus one comparator each). The per-entity
 * blocks pin the comparator cases: a body that differs from the stored
 * record is refused as an idempotency conflict and changes nothing
 * (AC-127); one that differs only in form or in what the server fills in
 * replays (AC-811).
 *
 * The race cases mirror the shape of AC-94 (data-integrity.test.ts), using
 * Promise.all on two inject() calls and asserting on the resulting status
 * code pair plus the committed DB state.
 */

import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  getDb,
  startApp,
  stopApp,
  login,
  authGet,
  authPost,
  authPatch,
  projectIdsInStatus,
} from '../../test/api-helpers.js';
import { expectSoundInvoices } from '../../test/invoiceRules.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';

/**
 * Project numbers are capped at 20 chars by the DB schema. Build a short
 * tag from a per-file counter so each test's number stays unique within
 * the file and inside the cap.
 */
let projectNumberCounter = 0;
function nextProjectNumber(prefix: string): string {
  projectNumberCounter++;
  // 20-char cap: "I-" + prefix (max 12) + "-" + counter (up to 4 digits)
  const capped = prefix.slice(0, 12);
  return `I-${capped}-${projectNumberCounter}`;
}

const draftLine = {
  description: 'Fliesen verlegen',
  quantity: 12.5,
  unit: 'm²',
  unitPrice: 48.9,
  taxRate: 19,
};
const anfahrtLine = {
  description: 'Anfahrt',
  quantity: 1,
  unit: 'pauschal',
  unitPrice: 35,
  taxRate: 7,
};

function ruleBody(id: string) {
  return {
    id,
    eventClass: 'project.transition_forward',
    stateFilter: 'abgerechnet',
    recipientSpec: { roles: ['owner', 'office'], includeAssignedWorkers: true, userIds: [] },
    enabled: true,
  };
}

describe('Idempotent create with client-supplied id', () => {
  let ownerToken: string;
  let seededCustomerId: string;
  let otherCustomerId: string;
  let projectId: string;
  let otherProjectId: string;
  let w1: string;
  let w2: string;

  /** The body the draft form sends: a partial recipient, every other field set. */
  function draftBody(id: string) {
    return {
      id,
      projectId,
      lines: [draftLine, anfahrtLine],
      recipient: { name: 'Abweichender Empfänger', ustId: 'DE111111111' },
      taxMode: 'standard',
      performanceDate: '2026-07-14',
    };
  }

  beforeAll(async () => {
    await startApp();
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    const customerRes = await authGet(ownerToken, '/api/customers');
    [seededCustomerId, otherCustomerId] = customerRes
      .json()
      .customers.map((c: { id: string }) => c.id);
    const projectRes = await authGet(ownerToken, '/api/projects');
    [projectId, otherProjectId] = projectRes.json().data.map((p: { id: string }) => p.id);
    const w1Tok = await login(SEED_USERS.worker1.username, SEED_DEFAULT_PASSWORD);
    const w2Tok = await login(SEED_USERS.worker2.username, SEED_DEFAULT_PASSWORD);
    w1 = (await authGet(w1Tok, '/api/auth/me')).json().user.id;
    w2 = (await authGet(w2Tok, '/api/auth/me')).json().user.id;
  });

  afterAll(async () => {
    await expectSoundInvoices(getDb());
    await stopApp();
  });

  // -----------------------------------------------------------------
  // The retry, per create endpoint
  // -----------------------------------------------------------------
  /**
   * One row per create endpoint: a body setting the create's optional
   * fields, and the number of stored records that body could have produced — counted by a field
   * other than the id, so a create that ignored the client id and
   * inserted a second row would show.
   */
  const creates: Array<{
    entity: string;
    path: () => string;
    body: (id: string) => Record<string, unknown>;
    stored: (body: Record<string, unknown>) => Promise<number>;
  }> = [
    {
      entity: 'customer',
      path: () => '/api/customers',
      body: (id) => ({
        id,
        name: `Retry Customer ${id}`,
        phone: '0111-2222',
        email: 'retry@example.de',
        address: { street: 'Teststr. 1', zip: '10115', city: 'Berlin' },
        notes: 'note',
        ustId: 'DE123456789',
      }),
      stored: async (body) => {
        const name = body.name as string;
        const res = await authGet(ownerToken, `/api/customers?search=${encodeURIComponent(name)}`);
        return res.json().customers.filter((c: { name: string }) => c.name === name).length;
      },
    },
    {
      entity: 'project',
      path: () => '/api/projects',
      body: (id) => ({
        id,
        number: nextProjectNumber('RETRY'),
        title: 'Retry Project',
        customerId: seededCustomerId,
        siteAddress: { street: 'Baustellenweg 3', zip: '50667', city: 'Köln' },
        plannedStart: '2026-07-01',
        plannedEnd: '2026-07-14',
        assignedWorkerIds: [w1],
        estimatedValue: 1234.5,
        notes: 'initial',
      }),
      stored: async (body) => {
        const number = body.number as string;
        const res = await authGet(
          ownerToken,
          `/api/projects?search=${encodeURIComponent(number)}&includeArchived=true`,
        );
        return res.json().data.filter((p: { number: string }) => p.number === number).length;
      },
    },
    {
      entity: 'project message',
      path: () => `/api/projects/${projectId}/messages`,
      body: (id) => ({ id, text: 'Gerüst steht.' }),
      stored: async () => {
        const res = await authGet(ownerToken, `/api/projects/${projectId}/messages`);
        return res.json().data.length;
      },
    },
    {
      entity: 'invoice draft',
      path: () => '/api/invoices',
      body: (id) => draftBody(id),
      stored: async () => {
        const res = await authGet(ownerToken, `/api/invoices?projectId=${projectId}`);
        return res.json().data.length;
      },
    },
    {
      entity: 'notification rule',
      path: () => '/api/notification-rules',
      body: (id) => ruleBody(id),
      stored: async () => {
        const res = await authGet(ownerToken, '/api/notification-rules');
        return res.json().data.length;
      },
    },
  ];

  describe.each(creates)('AC-811: a retried $entity create', ({ path, body, stored }) => {
    it('sent twice in a row stores the record once and reports it as created', async () => {
      const id = randomUUID();
      const payload = body(id);
      const before = await stored(payload);

      const first = await authPost(ownerToken, path(), payload);
      const second = await authPost(ownerToken, path(), payload);

      expect([first.statusCode, second.statusCode]).toEqual([201, 201]);
      expect(first.json().id).toBe(id);
      expect(second.json()).toEqual(first.json());
      expect(await stored(payload)).toBe(before + 1);
    });

    it('sent twice at once stores the record once and reports it as created', async () => {
      const id = randomUUID();
      const payload = body(id);
      const before = await stored(payload);

      const [a, b] = await Promise.all([
        authPost(ownerToken, path(), payload),
        authPost(ownerToken, path(), payload),
      ]);

      expect([a.statusCode, b.statusCode]).toEqual([201, 201]);
      expect([a.json().id, b.json().id]).toEqual([id, id]);
      expect(await stored(payload)).toBe(before + 1);
    });
  });

  // -----------------------------------------------------------------
  // Customers
  // -----------------------------------------------------------------
  describe('POST /api/customers', () => {
    function customerBody(id: string) {
      return {
        id,
        name: `Idem Customer ${id}`,
        phone: '0111-2222',
        email: 'idem@example.de',
        notes: 'Notiz',
        address: { street: 'A', zip: '12345', city: 'X' },
        ustId: 'DE111111111',
      };
    }

    it.each([
      ['name', { name: 'Different Name' }],
      ['phone', { phone: '0333-4444' }],
      ['phone (none)', { phone: null }],
      ['email', { email: 'anders@example.de' }],
      ['notes', { notes: 'Andere Notiz' }],
      ['notes (none)', { notes: null }],
      ['email (none)', { email: null }],
      ['ZIP', { address: { street: 'A', zip: '54321', city: 'X' } }],
      ['street', { address: { street: 'B', zip: '12345', city: 'X' } }],
      ['city', { address: { street: 'A', zip: '12345', city: 'Y' } }],
      ['address (none)', { address: null }],
      ['ustId', { ustId: 'DE222222222' }],
      ['ustId (none)', { ustId: null }],
    ])(
      'AC-127: rejects same id + different %s with 409 IDEMPOTENCY_CONFLICT and keeps the customer',
      async (_field, change) => {
        const id = randomUUID();
        expect((await authPost(ownerToken, '/api/customers', customerBody(id))).statusCode).toBe(
          201,
        );
        const before = (await authGet(ownerToken, `/api/customers/${id}`)).json();

        const second = await authPost(ownerToken, '/api/customers', {
          ...customerBody(id),
          ...change,
        });

        expect(second.statusCode).toBe(409);
        expect(second.json().code).toBe('IDEMPOTENCY_CONFLICT');
        expect((await authGet(ownerToken, `/api/customers/${id}`)).json()).toEqual(before);
      },
    );

    it('AC-127: concurrent same id + different body → one 201, one 409, the committed row matches the winner', async () => {
      const id = randomUUID();
      const bodyA = { id, name: `Race Diff A ${id}` };
      const bodyB = { id, name: `Race Diff B ${id}` };
      const [a, b] = await Promise.all([
        authPost(ownerToken, '/api/customers', bodyA),
        authPost(ownerToken, '/api/customers', bodyB),
      ]);
      const codes = [a.statusCode, b.statusCode].sort();
      expect(codes).toEqual([201, 409]);

      const winner = a.statusCode === 201 ? bodyA : bodyB;
      const loser = a.statusCode === 201 ? b : a;
      expect(loser.json().code).toBe('IDEMPOTENCY_CONFLICT');

      const getRes = await authGet(ownerToken, `/api/customers/${id}`);
      expect(getRes.statusCode).toBe(200);
      expect(getRes.json().name).toBe(winner.name);
    });
  });

  // -----------------------------------------------------------------
  // Projects
  // -----------------------------------------------------------------
  describe('POST /api/projects', () => {
    function projectBody(id: string) {
      return {
        id,
        number: nextProjectNumber('DIFF'),
        title: 'Idem Project',
        customerId: seededCustomerId,
        siteAddress: { street: 'Baustellenweg 3', zip: '50667', city: 'Köln' },
        plannedStart: '2026-07-01',
        plannedEnd: '2026-07-14',
        assignedWorkerIds: [w1],
        estimatedValue: 1234.5,
        notes: 'Notiz',
      };
    }

    it.each([
      ['number', () => ({ number: nextProjectNumber('OTHER') })],
      ['title', () => ({ title: 'Different Title' })],
      ['customer', () => ({ customerId: otherCustomerId })],
      [
        'site street',
        () => ({ siteAddress: { street: 'Baustellenweg 4', zip: '50667', city: 'Köln' } }),
      ],
      [
        'site ZIP',
        () => ({ siteAddress: { street: 'Baustellenweg 3', zip: '50668', city: 'Köln' } }),
      ],
      [
        'site city',
        () => ({ siteAddress: { street: 'Baustellenweg 3', zip: '50667', city: 'Bonn' } }),
      ],
      ['site address (none)', () => ({ siteAddress: null })],
      ['plannedStart', () => ({ plannedStart: '2026-07-02' })],
      ['plannedStart (none)', () => ({ plannedStart: null })],
      ['plannedEnd', () => ({ plannedEnd: '2026-07-15' })],
      ['plannedEnd (none)', () => ({ plannedEnd: null })],
      ['worker', () => ({ assignedWorkerIds: [w2] })],
      // An omitted worker list stores none, which differs from the stored [w1].
      ['worker list (omitted)', () => ({ assignedWorkerIds: undefined })],
      ['estimatedValue', () => ({ estimatedValue: 1234.51 })],
      ['estimatedValue (none)', () => ({ estimatedValue: null })],
      ['notes', () => ({ notes: 'Andere Notiz' })],
      ['notes (none)', () => ({ notes: null })],
    ])(
      'AC-127: rejects same id + different %s with 409 IDEMPOTENCY_CONFLICT and keeps the project',
      async (_field, change) => {
        const id = randomUUID();
        const body = projectBody(id);
        expect((await authPost(ownerToken, '/api/projects', body)).statusCode).toBe(201);
        const before = (await authGet(ownerToken, `/api/projects/${id}`)).json();

        const second = await authPost(ownerToken, '/api/projects', { ...body, ...change() });

        expect(second.statusCode).toBe(409);
        expect(second.json().code).toBe('IDEMPOTENCY_CONFLICT');
        expect((await authGet(ownerToken, `/api/projects/${id}`)).json()).toEqual(before);
      },
    );

    it('AC-127: rejects a retry once the project has moved on and keeps the project', async () => {
      const id = randomUUID();
      const body = projectBody(id);
      const created = await authPost(ownerToken, '/api/projects', body);
      expect(created.statusCode).toBe(201);
      const moved = await authPost(ownerToken, `/api/projects/${id}/transition/forward`, {
        expectedStatus: created.json().status,
      });
      expect(moved.statusCode).toBe(200);
      const before = (await authGet(ownerToken, `/api/projects/${id}`)).json();

      const retry = await authPost(ownerToken, '/api/projects', body);

      expect(retry.statusCode).toBe(409);
      expect(retry.json().code).toBe('IDEMPOTENCY_CONFLICT');
      expect((await authGet(ownerToken, `/api/projects/${id}`)).json()).toEqual(before);
    });

    it('AC-811: replays when only assignedWorkerIds order differs (set semantics)', async () => {
      const id = randomUUID();
      const number = nextProjectNumber('WORKERS');
      const first = await authPost(ownerToken, '/api/projects', {
        id,
        number,
        title: 'Worker Order',
        customerId: seededCustomerId,
        assignedWorkerIds: [w1, w2],
      });
      expect(first.statusCode).toBe(201);

      const second = await authPost(ownerToken, '/api/projects', {
        id,
        number,
        title: 'Worker Order',
        customerId: seededCustomerId,
        assignedWorkerIds: [w2, w1],
      });
      expect(second.statusCode).toBe(201);
      expect(second.json().id).toBe(id);
    });

    it('AC-811: replays when estimatedValue exceeds numeric(12,2) precision (incoming rounded to match stored)', async () => {
      const id = randomUUID();
      const number = nextProjectNumber('ROUND');
      const body = {
        id,
        number,
        title: 'Rounding Replay',
        customerId: seededCustomerId,
        // 1234.567 → Postgres numeric(12,2) → stored as 1234.57. A naive
        // comparator would reject the retry; the rounding rule in
        // idempotency.ts treats both sides as cent-accurate scalars.
        estimatedValue: 1234.567,
      };
      const first = await authPost(ownerToken, '/api/projects', body);
      expect(first.statusCode).toBe(201);
      const second = await authPost(ownerToken, '/api/projects', body);
      expect(second.statusCode).toBe(201);
      expect(second.json().id).toBe(id);
    });

    it('AC-127: concurrent same id + different body → one 201, one 409, the committed row matches the winner', async () => {
      const id = randomUUID();
      const bodyA = {
        id,
        number: nextProjectNumber('RACEA'),
        title: 'Race Diff A',
        customerId: seededCustomerId,
      };
      const bodyB = {
        id,
        number: nextProjectNumber('RACEB'),
        title: 'Race Diff B',
        customerId: seededCustomerId,
      };
      const [a, b] = await Promise.all([
        authPost(ownerToken, '/api/projects', bodyA),
        authPost(ownerToken, '/api/projects', bodyB),
      ]);
      const codes = [a.statusCode, b.statusCode].sort();
      expect(codes).toEqual([201, 409]);

      const winner = a.statusCode === 201 ? bodyA : bodyB;
      const loser = a.statusCode === 201 ? b : a;
      expect(loser.json().code).toBe('IDEMPOTENCY_CONFLICT');

      const getRes = await authGet(ownerToken, `/api/projects/${id}`);
      expect(getRes.statusCode).toBe(200);
      expect(getRes.json().number).toBe(winner.number);
      expect(getRes.json().title).toBe(winner.title);
    });
  });

  // -----------------------------------------------------------------
  // Invoice drafts
  // -----------------------------------------------------------------
  describe('POST /api/invoices', () => {
    it('AC-811: replays a body that leaves recipient, tax mode and date to the server', async () => {
      const id = randomUUID();
      const body = { id, projectId };
      expect((await authPost(ownerToken, '/api/invoices', body)).statusCode).toBe(201);
      const second = await authPost(ownerToken, '/api/invoices', body);
      expect(second.statusCode).toBe(201);
      expect(second.json().id).toBe(id);
    });

    it('AC-811: replays after a change to the customer its recipient was taken from', async () => {
      const id = randomUUID();
      const body = { id, projectId };
      expect((await authPost(ownerToken, '/api/invoices', body)).statusCode).toBe(201);
      const project = (await authGet(ownerToken, `/api/projects/${projectId}`)).json();
      const customer = (await authGet(ownerToken, `/api/customers/${project.customerId}`)).json();
      const renamed = await authPatch(ownerToken, `/api/customers/${customer.id}`, {
        expectedVersion: customer.version,
        name: `${customer.name} (neu)`,
      });
      expect(renamed.statusCode).toBe(200);

      const second = await authPost(ownerToken, '/api/invoices', body);
      expect(second.statusCode).toBe(201);
      expect(second.json().id).toBe(id);
    });

    it.each([
      ['projectId', () => ({ projectId: otherProjectId })],
      ['type', () => ({ type: 'abschlag' })],
      [
        'lines',
        () => ({ lines: [{ ...draftLine, description: 'Fliesen verfugen' }, anfahrtLine] }),
      ],
      [
        'recipient name',
        () => ({ recipient: { name: 'Anderer Empfänger', ustId: 'DE111111111' } }),
      ],
      [
        'recipient address',
        () => ({
          recipient: {
            name: 'Abweichender Empfänger',
            ustId: 'DE111111111',
            address: { street: 'Anderswo 9', zip: '80331', city: 'München' },
          },
        }),
      ],
      [
        'recipient address (none)',
        () => ({
          recipient: { name: 'Abweichender Empfänger', ustId: 'DE111111111', address: null },
        }),
      ],
      [
        'recipient VAT ID',
        () => ({ recipient: { name: 'Abweichender Empfänger', ustId: 'DE999999999' } }),
      ],
      [
        'recipient VAT ID (none)',
        () => ({ recipient: { name: 'Abweichender Empfänger', ustId: null } }),
      ],
      ['taxMode', () => ({ taxMode: 'reverse_charge' })],
      ['performanceDate', () => ({ performanceDate: '2026-07-15' })],
      ['performanceDate (none)', () => ({ performanceDate: null })],
    ])(
      'AC-127: rejects same id + different %s with 409 IDEMPOTENCY_CONFLICT and keeps the draft',
      async (_field, change) => {
        const id = randomUUID();
        expect((await authPost(ownerToken, '/api/invoices', draftBody(id))).statusCode).toBe(201);
        const before = (await authGet(ownerToken, `/api/invoices/${id}`)).json();

        const second = await authPost(ownerToken, '/api/invoices', {
          ...draftBody(id),
          ...change(),
        });

        expect(second.statusCode).toBe(409);
        expect(second.json().code).toBe('IDEMPOTENCY_CONFLICT');
        expect((await authGet(ownerToken, `/api/invoices/${id}`)).json()).toEqual(before);
      },
    );

    it('AC-127: rejects a retry once the draft has been issued and keeps the invoice', async () => {
      const [readyProjectId] = await projectIdsInStatus(ownerToken, 'rechnung_faellig');
      const id = randomUUID();
      const body = { ...draftBody(id), projectId: readyProjectId };
      const created = await authPost(ownerToken, '/api/invoices', body);
      expect(created.statusCode).toBe(201);
      const issued = await authPost(ownerToken, `/api/invoices/${id}/issue`, {
        expectedVersion: created.json().version,
      });
      expect(issued.statusCode).toBe(200);
      const before = (await authGet(ownerToken, `/api/invoices/${id}`)).json();

      const retry = await authPost(ownerToken, '/api/invoices', body);

      expect(retry.statusCode).toBe(409);
      expect(retry.json().code).toBe('IDEMPOTENCY_CONFLICT');
      expect((await authGet(ownerToken, `/api/invoices/${id}`)).json()).toEqual(before);
    });
  });

  // -----------------------------------------------------------------
  // Notification rules
  // -----------------------------------------------------------------
  describe('POST /api/notification-rules', () => {
    it.each([
      ['eventClass', () => ({ eventClass: 'project.transition_backward' })],
      ['stateFilter', () => ({ stateFilter: 'geplant' })],
      ['stateFilter (none)', () => ({ stateFilter: null })],
      [
        'recipient roles',
        () => ({ recipientSpec: { ...ruleBody('').recipientSpec, roles: ['owner'] } }),
      ],
      [
        'assigned-workers flag',
        () => ({ recipientSpec: { ...ruleBody('').recipientSpec, includeAssignedWorkers: false } }),
      ],
      [
        'recipient users',
        () => ({ recipientSpec: { ...ruleBody('').recipientSpec, userIds: [w1] } }),
      ],
      ['enabled', () => ({ enabled: false })],
    ])(
      'AC-127: rejects same id + different %s with 409 IDEMPOTENCY_CONFLICT and keeps the rule',
      async (_field, change) => {
        const id = randomUUID();
        expect(
          (await authPost(ownerToken, '/api/notification-rules', ruleBody(id))).statusCode,
        ).toBe(201);
        const before = (await authGet(ownerToken, `/api/notification-rules/${id}`)).json();

        const second = await authPost(ownerToken, '/api/notification-rules', {
          ...ruleBody(id),
          ...change(),
        });

        expect(second.statusCode).toBe(409);
        expect(second.json().code).toBe('IDEMPOTENCY_CONFLICT');
        expect((await authGet(ownerToken, `/api/notification-rules/${id}`)).json()).toEqual(before);
      },
    );
  });
});
