/**
 * Integration tests: client-supplied id / idempotent create.
 *
 * Exercises POST /api/customers and POST /api/projects with the optional
 * `id` field: fresh insert, replay on identical body, IDEMPOTENCY_CONFLICT
 * on mismatched body, malformed id rejection, and the two race cases
 * (same id + same body, same id + different body). POST /api/invoices
 * (AC-791) and POST /api/notification-rules (AC-792) get the replay, the
 * same-body race and the conflict (AC-127).
 *
 * The race cases mirror the shape of AC-94 (data-integrity.test.ts), using
 * Promise.all on two inject() calls and asserting on the resulting status
 * code pair plus the committed DB state.
 */

import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startApp, stopApp, login, authGet, authPost, authPatch } from '../../test/api-helpers.js';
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

describe('Idempotent create with client-supplied id', () => {
  let ownerToken: string;
  let seededCustomerId: string;

  beforeAll(async () => {
    await startApp();
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    const customerRes = await authGet(ownerToken, '/api/customers');
    seededCustomerId = customerRes.json().customers[0].id;
  });

  afterAll(async () => {
    await stopApp();
  });

  // -----------------------------------------------------------------
  // Customers
  // -----------------------------------------------------------------
  describe('POST /api/customers', () => {
    it('accepts a client-supplied UUID and returns the new row with that id', async () => {
      const id = randomUUID();
      const res = await authPost(ownerToken, '/api/customers', {
        id,
        name: 'Idempotent Customer 1',
        phone: '0123-4567',
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().id).toBe(id);
      expect(res.json().name).toBe('Idempotent Customer 1');
    });

    it('replays an identical body under the same id and does not duplicate the row', async () => {
      const id = randomUUID();
      const body = {
        id,
        name: 'Idempotent Customer 2',
        phone: '0111-2222',
        email: 'idem2@example.de',
        address: { street: 'Teststr. 1', zip: '10115', city: 'Berlin' },
        notes: 'note',
      };
      const first = await authPost(ownerToken, '/api/customers', body);
      expect(first.statusCode).toBe(201);
      const firstId = first.json().id;

      const second = await authPost(ownerToken, '/api/customers', body);
      expect(second.statusCode).toBe(201);
      expect(second.json().id).toBe(firstId);

      // Search the listing for this name — must see exactly one hit.
      const list = await authGet(
        ownerToken,
        `/api/customers?search=${encodeURIComponent('Idempotent Customer 2')}`,
      );
      const matches = list
        .json()
        .customers.filter((c: Record<string, unknown>) => c.name === 'Idempotent Customer 2');
      expect(matches).toHaveLength(1);
    });

    it('rejects same id + different body with 409 IDEMPOTENCY_CONFLICT', async () => {
      const id = randomUUID();
      const first = await authPost(ownerToken, '/api/customers', {
        id,
        name: 'Idempotent Customer 3',
      });
      expect(first.statusCode).toBe(201);

      const second = await authPost(ownerToken, '/api/customers', {
        id,
        name: 'Different Name',
      });
      expect(second.statusCode).toBe(409);
      expect(second.json().code).toBe('IDEMPOTENCY_CONFLICT');
    });

    it('rejects same id + address-only mismatch with 409', async () => {
      const id = randomUUID();
      const base = {
        id,
        name: 'Idem Addr',
        address: { street: 'A', zip: '12345', city: 'X' },
      };
      expect((await authPost(ownerToken, '/api/customers', base)).statusCode).toBe(201);

      const mismatched = await authPost(ownerToken, '/api/customers', {
        ...base,
        address: { street: 'A', zip: '12345', city: 'Y' },
      });
      expect(mismatched.statusCode).toBe(409);
      expect(mismatched.json().code).toBe('IDEMPOTENCY_CONFLICT');
    });

    it('omitted id still produces a server-generated id (existing behavior preserved)', async () => {
      const res = await authPost(ownerToken, '/api/customers', {
        name: 'Server Generated Id',
      });
      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(typeof body.id).toBe('string');
      // UUID v4 sanity check — Postgres defaultRandom() emits v4.
      expect(body.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );
    });

    it('rejects a malformed id with a client-error validation response', async () => {
      const res = await authPost(ownerToken, '/api/customers', {
        id: 'not-a-uuid',
        name: 'Malformed Id',
      });
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(res.statusCode).toBeLessThan(500);
      expect(res.json().code).toBe('VALIDATION_ERROR');
    });
  });

  // -----------------------------------------------------------------
  // Projects
  // -----------------------------------------------------------------
  describe('POST /api/projects', () => {
    it('accepts a client-supplied UUID and returns the new row with that id', async () => {
      const id = randomUUID();
      const res = await authPost(ownerToken, '/api/projects', {
        id,
        number: nextProjectNumber('FRESH'),
        title: 'Idem Project 1',
        customerId: seededCustomerId,
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().id).toBe(id);
    });

    it('AC-477: replays an identical body under the same id and does not duplicate the row', async () => {
      const id = randomUUID();
      const number = nextProjectNumber('REPLAY');
      const body = {
        id,
        number,
        title: 'Idem Project 2',
        customerId: seededCustomerId,
        plannedStart: '2026-07-01',
        plannedEnd: '2026-07-14',
        estimatedValue: 1234.5,
        notes: 'initial',
      };
      const first = await authPost(ownerToken, '/api/projects', body);
      expect(first.statusCode).toBe(201);
      const second = await authPost(ownerToken, '/api/projects', body);
      expect(second.statusCode).toBe(201);
      expect(second.json().id).toBe(first.json().id);

      // Only one row must carry this number.
      const list = await authGet(ownerToken, '/api/projects');
      const hits = list.json().data.filter((p: Record<string, unknown>) => p.number === number);
      expect(hits).toHaveLength(1);
    });

    it('rejects same id + different body with 409 IDEMPOTENCY_CONFLICT', async () => {
      const id = randomUUID();
      const firstNumber = nextProjectNumber('DIFF');
      const first = await authPost(ownerToken, '/api/projects', {
        id,
        number: firstNumber,
        title: 'Idem Project 3',
        customerId: seededCustomerId,
      });
      expect(first.statusCode).toBe(201);

      const second = await authPost(ownerToken, '/api/projects', {
        id,
        number: firstNumber,
        title: 'Different Title',
        customerId: seededCustomerId,
      });
      expect(second.statusCode).toBe(409);
      expect(second.json().code).toBe('IDEMPOTENCY_CONFLICT');
    });

    it('replays when only assignedWorkerIds order differs (set semantics)', async () => {
      // Get two worker ids.
      const w1Tok = await login(SEED_USERS.worker1.username, SEED_DEFAULT_PASSWORD);
      const w2Tok = await login(SEED_USERS.worker2.username, SEED_DEFAULT_PASSWORD);
      const w1 = (await authGet(w1Tok, '/api/auth/me')).json().user.id;
      const w2 = (await authGet(w2Tok, '/api/auth/me')).json().user.id;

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
      expect(second.json().id).toBe(first.json().id);
    });

    it('omitted id still produces a server-generated id (existing behavior preserved)', async () => {
      const res = await authPost(ownerToken, '/api/projects', {
        number: nextProjectNumber('NOCLI'),
        title: 'No Client Id',
        customerId: seededCustomerId,
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );
    });

    it('rejects a malformed id with a client-error validation response', async () => {
      const res = await authPost(ownerToken, '/api/projects', {
        id: 'not-a-uuid',
        number: nextProjectNumber('BADID'),
        title: 'Malformed Id',
        customerId: seededCustomerId,
      });
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(res.statusCode).toBeLessThan(500);
      expect(res.json().code).toBe('VALIDATION_ERROR');
    });

    it('replays when estimatedValue exceeds numeric(12,2) precision (incoming rounded to match stored)', async () => {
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
      expect(second.json().id).toBe(first.json().id);
    });

    it('retry with omitted assignedWorkerIds against stored [w1] → 409 (not a logical match)', async () => {
      const w1Tok = await login(SEED_USERS.worker1.username, SEED_DEFAULT_PASSWORD);
      const w1 = (await authGet(w1Tok, '/api/auth/me')).json().user.id;

      const id = randomUUID();
      const number = nextProjectNumber('WOMIT');
      const first = await authPost(ownerToken, '/api/projects', {
        id,
        number,
        title: 'Omit Workers',
        customerId: seededCustomerId,
        assignedWorkerIds: [w1],
      });
      expect(first.statusCode).toBe(201);

      // Second call drops the field. Comparator treats `undefined` as `[]`
      // (empty set), which does not match stored `[w1]` → IDEMPOTENCY_CONFLICT.
      const second = await authPost(ownerToken, '/api/projects', {
        id,
        number,
        title: 'Omit Workers',
        customerId: seededCustomerId,
      });
      expect(second.statusCode).toBe(409);
      expect(second.json().code).toBe('IDEMPOTENCY_CONFLICT');
    });

    it('duplicate number without client id produces a templated 409 mentioning the number', async () => {
      const number = nextProjectNumber('DUPNUM');
      const first = await authPost(ownerToken, '/api/projects', {
        number,
        title: 'first',
        customerId: seededCustomerId,
      });
      expect(first.statusCode).toBe(201);

      const second = await authPost(ownerToken, '/api/projects', {
        number,
        title: 'second',
        customerId: seededCustomerId,
      });
      expect(second.statusCode).toBe(409);
      const body = second.json();
      expect(body.code).toBe('CONFLICT');
      expect(body.message).toBe(`Projektnummer "${number}" ist bereits vergeben.`);
    });
  });

  // -----------------------------------------------------------------
  // Races (Promise.all pairs, same id)
  // -----------------------------------------------------------------
  describe('Concurrent POSTs with the same client-supplied id', () => {
    it('customers: same id + same body → exactly one row, both calls succeed', async () => {
      const id = randomUUID();
      const body = { id, name: `Race Same Body ${id}` };
      const [a, b] = await Promise.all([
        authPost(ownerToken, '/api/customers', body),
        authPost(ownerToken, '/api/customers', body),
      ]);
      expect(a.statusCode).toBe(201);
      expect(b.statusCode).toBe(201);
      expect(a.json().id).toBe(id);
      expect(b.json().id).toBe(id);

      const list = await authGet(
        ownerToken,
        `/api/customers?search=${encodeURIComponent(body.name)}`,
      );
      expect(
        list.json().customers.filter((c: Record<string, unknown>) => c.name === body.name),
      ).toHaveLength(1);
    });

    it('customers: same id + different body → one 201, one 409, one row committed matches the winner', async () => {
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

    it('projects: same id + same body → exactly one row, both calls succeed', async () => {
      const id = randomUUID();
      const number = nextProjectNumber('RACESAME');
      const body = {
        id,
        number,
        title: 'Race Same Project',
        customerId: seededCustomerId,
      };
      const [a, b] = await Promise.all([
        authPost(ownerToken, '/api/projects', body),
        authPost(ownerToken, '/api/projects', body),
      ]);
      expect(a.statusCode).toBe(201);
      expect(b.statusCode).toBe(201);
      expect(a.json().id).toBe(id);
      expect(b.json().id).toBe(id);

      const list = await authGet(ownerToken, '/api/projects');
      expect(
        list.json().data.filter((p: Record<string, unknown>) => p.number === number),
      ).toHaveLength(1);
    });

    it('projects: same id + different body → one 201, one 409, one row committed matches the winner', async () => {
      const id = randomUUID();
      const numberA = nextProjectNumber('RACEA');
      const numberB = nextProjectNumber('RACEB');
      const bodyA = {
        id,
        number: numberA,
        title: 'Race Diff A',
        customerId: seededCustomerId,
      };
      const bodyB = {
        id,
        number: numberB,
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
    let projectId: string;
    let otherProjectId: string;

    beforeAll(async () => {
      const res = await authGet(ownerToken, '/api/projects?limit=200');
      [projectId, otherProjectId] = res.json().data.map((p: { id: string }) => p.id);
    });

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

    /** The body the draft form sends: a partial recipient, every other field set. */
    function draftBody(id: string) {
      return {
        id,
        projectId,
        lines: [draftLine, anfahrtLine],
        recipient: { name: 'Abweichender Empfänger' },
        taxMode: 'standard',
        performanceDate: '2026-07-14',
      };
    }

    async function draftIds(): Promise<string[]> {
      const res = await authGet(ownerToken, `/api/invoices?projectId=${projectId}`);
      return res.json().data.map((i: { id: string }) => i.id);
    }

    it('AC-791: replays an identical body under the same id and stores the draft once', async () => {
      const id = randomUUID();
      const before = await draftIds();
      const first = await authPost(ownerToken, '/api/invoices', draftBody(id));
      expect(first.statusCode).toBe(201);
      const second = await authPost(ownerToken, '/api/invoices', draftBody(id));
      expect(second.statusCode).toBe(201);
      expect(second.json().id).toBe(id);
      expect(await draftIds()).toHaveLength(before.length + 1);
    });

    it('AC-791: replays a body that leaves recipient, tax mode and date to the server', async () => {
      const id = randomUUID();
      const body = { id, projectId };
      expect((await authPost(ownerToken, '/api/invoices', body)).statusCode).toBe(201);
      const second = await authPost(ownerToken, '/api/invoices', body);
      expect(second.statusCode).toBe(201);
      expect(second.json().id).toBe(id);
    });

    it('AC-791: two concurrent identical creates store the draft once', async () => {
      const id = randomUUID();
      const before = await draftIds();
      const [a, b] = await Promise.all([
        authPost(ownerToken, '/api/invoices', draftBody(id)),
        authPost(ownerToken, '/api/invoices', draftBody(id)),
      ]);
      expect([a.statusCode, b.statusCode]).toEqual([201, 201]);
      expect(await draftIds()).toHaveLength(before.length + 1);
    });

    it('AC-791: replays after a change to the customer its recipient was taken from', async () => {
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
      [
        'lines',
        () => ({ lines: [{ ...draftLine, description: 'Fliesen verfugen' }, anfahrtLine] }),
      ],
      ['recipient', () => ({ recipient: { name: 'Anderer Empfänger' } })],
      ['taxMode', () => ({ taxMode: 'reverse_charge' })],
      ['performanceDate', () => ({ performanceDate: '2026-07-15' })],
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
      const ready = await authGet(ownerToken, '/api/projects?status=rechnung_faellig&limit=200');
      const readyProjectId = ready.json().data[0].id as string;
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
    function ruleBody(id: string) {
      return {
        id,
        eventClass: 'project.transition_forward',
        stateFilter: 'abgerechnet',
        recipientSpec: { roles: ['owner', 'office'], includeAssignedWorkers: true, userIds: [] },
        enabled: true,
      };
    }

    async function ruleIds(): Promise<string[]> {
      const res = await authGet(ownerToken, '/api/notification-rules');
      return res.json().data.map((r: { id: string }) => r.id);
    }

    it('AC-792: replays an identical body under the same id and stores the rule once', async () => {
      const id = randomUUID();
      const before = await ruleIds();
      const first = await authPost(ownerToken, '/api/notification-rules', ruleBody(id));
      expect(first.statusCode).toBe(201);
      const second = await authPost(ownerToken, '/api/notification-rules', ruleBody(id));
      expect(second.statusCode).toBe(201);
      expect(second.json().id).toBe(id);
      expect(await ruleIds()).toHaveLength(before.length + 1);
    });

    it('AC-792: two concurrent identical creates store the rule once', async () => {
      const id = randomUUID();
      const before = await ruleIds();
      const [a, b] = await Promise.all([
        authPost(ownerToken, '/api/notification-rules', ruleBody(id)),
        authPost(ownerToken, '/api/notification-rules', ruleBody(id)),
      ]);
      expect([a.statusCode, b.statusCode]).toEqual([201, 201]);
      expect(await ruleIds()).toHaveLength(before.length + 1);
    });

    it.each([
      ['eventClass', { eventClass: 'project.transition_backward' }],
      ['stateFilter', { stateFilter: 'geplant' }],
      [
        'recipientSpec',
        { recipientSpec: { roles: ['owner'], includeAssignedWorkers: true, userIds: [] } },
      ],
      ['enabled', { enabled: false }],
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
          ...change,
        });

        expect(second.statusCode).toBe(409);
        expect(second.json().code).toBe('IDEMPOTENCY_CONFLICT');
        expect((await authGet(ownerToken, `/api/notification-rules/${id}`)).json()).toEqual(before);
      },
    );
  });
});
