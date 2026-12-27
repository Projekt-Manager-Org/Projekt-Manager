/**
 * API integration tests: Customer CRUD operations.
 *
 * Runs against a real test database via Fastify inject (no network).
 *
 * Routes:
 *   GET    /api/customers           → list customers (with search, pagination)
 *   GET    /api/customers/:id       → get single customer (with archived-project count)
 *   POST   /api/customers           → create customer
 *   PATCH  /api/customers/:id       → update customer (PATCH semantics)
 *
 * Permission model:
 *   - All authenticated users can read customers (customer:read)
 *   - owner and office can create/update (customer:write)
 *   - owner can delete customers (customer:delete)
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import {
  startApp,
  stopApp,
  login,
  authGet,
  authPost,
  authPatch,
  authDelete,
  expectedVersion,
} from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { STRINGS } from '../../config/strings.js';
import { createDatabase } from '../db/connection.js';

describe('Customer CRUD Operations', () => {
  let ownerToken: string;
  let workerToken: string;

  /** 'Familie Testmann', used by the read and delete tests. */
  let createdCustomerId: string;

  beforeAll(async () => {
    await startApp();
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    workerToken = await login(SEED_USERS.worker1.username, SEED_DEFAULT_PASSWORD);
    const res = await authPost(ownerToken, '/api/customers', { name: 'Familie Testmann' });
    createdCustomerId = res.json().id;
  });

  afterAll(async () => {
    await stopApp();
  });

  const ADDRESS = { street: 'Industriestr. 42', zip: '50667', city: 'Köln' };
  /** Every field a user can enter; no value occurs twice. */
  const ENTERED = {
    name: 'Schmidt GmbH Test',
    phone: '0221-1234567',
    email: 'kontakt@schmidt-test.de',
    address: ADDRESS,
    ustId: 'DE111222333',
    // Notes have no limit (data-model.md §5.6).
    notes: 'Bestandskunde seit 2020. '.repeat(100),
  };

  /** Creates a customer as the forms do, with the id it is stored under. */
  async function create(fields: Record<string, unknown>): Promise<string> {
    const id = crypto.randomUUID();
    const res = await authPost(ownerToken, '/api/customers', { id, ...fields });
    expect(res.statusCode, res.body).toBe(201);
    return `/api/customers/${id}`;
  }
  const read = async (path: string) => (await authGet(ownerToken, path)).json();

  describe('AC-867: a created customer', () => {
    it('is stored with every value entered', async () => {
      expect(await read(await create(ENTERED))).toMatchObject(ENTERED);
    });

    it('is stored with only a name', async () => {
      expect(await read(await create({ name: 'Minimal Kunde' }))).toMatchObject({
        name: 'Minimal Kunde',
        phone: null,
        email: null,
        address: null,
        ustId: null,
        notes: null,
      });
    });
  });

  describe('AC-868: a saved edit', () => {
    const changes: Array<[string, Record<string, unknown>]> = [
      ['a new name', { name: 'Schmidt AG' }],
      ['a new phone', { phone: '0170-9876543' }],
      ['a new email', { email: 'neu@schmidt-test.de' }],
      ['a new address', { address: { street: 'Ring 7', zip: '51103', city: 'Bonn' } }],
      ['a new USt-IdNr.', { ustId: 'DE999888777' }],
      ['new notes', { notes: 'Zahlt spät' }],
      ['an emptied phone', { phone: null }],
      ['an emptied email', { email: null }],
      ['an emptied address', { address: null }],
      ['an emptied USt-IdNr.', { ustId: null }],
      ['emptied notes', { notes: null }],
    ];
    it.each(changes)('stores %s and keeps every other value', async (_, change) => {
      const path = await create(ENTERED);

      const res = await authPatch(ownerToken, path, {
        ...(await expectedVersion(ownerToken, path)),
        ...change,
      });

      expect(res.statusCode).toBe(200);
      expect(await read(path)).toMatchObject({ ...ENTERED, ...change });
    });
  });

  describe('AC-520, AC-538, AC-521: refused input changes nothing', () => {
    const refused: Array<[string, Record<string, unknown>]> = [
      ['AC-520: an empty name', { name: '' }],
      ['AC-520: a whitespace-only name', { name: '   ' }],
      ['AC-538: a name over 255 characters', { name: 'n'.repeat(256) }],
      ['AC-538: a phone over 100 characters', { phone: '1'.repeat(101) }],
      ['AC-538: an email over 255 characters', { email: 'e'.repeat(256) }],
      [
        'AC-538: a street over 200 characters',
        { address: { street: 's'.repeat(201), zip: '50667', city: 'Köln' } },
      ],
      [
        'AC-538: a zip over 20 characters',
        { address: { street: 'Hauptstr. 1', zip: '5'.repeat(21), city: 'Köln' } },
      ],
      [
        'AC-538: a city over 200 characters',
        { address: { street: 'Hauptstr. 1', zip: '50667', city: 'c'.repeat(201) } },
      ],
      ['AC-538: a USt-IdNr. over 50 characters', { ustId: 'D'.repeat(51) }],
      // Each part missing, empty and blank.
      ...(['street', 'zip', 'city'] as const).flatMap(
        (part): Array<[string, Record<string, unknown>]> =>
          [undefined, '', '   '].map((value) => [
            `AC-521: an address whose ${part} is ${JSON.stringify(value)}`,
            { address: { ...ADDRESS, [part]: value } },
          ]),
      ),
    ];

    const expectRefused = (res: { statusCode: number; json: () => Record<string, unknown> }) => {
      expect(res.statusCode).toBe(422);
      expect(res.json().code).toBe('VALIDATION_ERROR');
      expect(res.json().message).toBe(STRINGS.errors.invalidInput);
    };

    it.each(refused)('POST refuses %s and creates nothing', async (_label, fields) => {
      const totalBefore = (await authGet(ownerToken, '/api/customers')).json().total;

      const res = await authPost(ownerToken, '/api/customers', {
        name: 'Refused Fixture',
        ...fields,
      });

      expectRefused(res);
      expect((await authGet(ownerToken, '/api/customers')).json().total).toBe(totalBefore);
    });

    it.each(refused)('PATCH refuses %s and changes nothing', async (_label, fields) => {
      const created = await authPost(ownerToken, '/api/customers', {
        name: 'Unchanged Fixture',
        phone: '0221-1',
        email: 'a@b.de',
        address: { street: 'Hauptstr. 1', zip: '50667', city: 'Köln' },
      });
      const url = `/api/customers/${created.json().id}`;
      const before = (await authGet(ownerToken, url)).json();

      const res = await authPatch(ownerToken, url, {
        ...(await expectedVersion(ownerToken, url)),
        ...fields,
      });

      expectRefused(res);
      expect((await authGet(ownerToken, url)).json()).toEqual(before);
    });

    it('AC-520: POST refuses a customer without a name', async () => {
      const totalBefore = (await authGet(ownerToken, '/api/customers')).json().total;

      expectRefused(await authPost(ownerToken, '/api/customers', { phone: '0221-0000000' }));

      expect((await authGet(ownerToken, '/api/customers')).json().total).toBe(totalBefore);
    });

    it('AC-538: accepts values exactly at each limit', async () => {
      const res = await authPost(ownerToken, '/api/customers', {
        name: 'n'.repeat(255),
        phone: '1'.repeat(100),
        email: 'e'.repeat(255),
        address: { street: 's'.repeat(200), zip: '5'.repeat(20), city: 'c'.repeat(200) },
        ustId: 'D'.repeat(50),
      });

      expect(res.statusCode).toBe(201);
    });
  });

  // ---------------------------------------------------------------
  // List customers; AC-524: search
  // ---------------------------------------------------------------
  describe('List customers', () => {
    it('returns all customers', async () => {
      const res = await authGet(ownerToken, '/api/customers');

      expect(res.statusCode).toBe(200);

      const body = res.json();
      expect(body.customers).toBeDefined();
      expect(Array.isArray(body.customers)).toBe(true);
      expect(body.total).toBeGreaterThanOrEqual(1);
    });

    it('respects limit and offset parameters', async () => {
      const res = await authGet(ownerToken, '/api/customers?limit=2&offset=0');

      expect(res.statusCode).toBe(200);

      const body = res.json();
      expect(body.customers.length).toBeLessThanOrEqual(2);
    });

    it('AC-524: finds exactly the customers whose name contains the text, in any case', async () => {
      for (const name of ['Malerbetrieb QUARZSAND', 'Quarzsandwerk Süd', 'Quarzband']) {
        await create({ name });
      }

      const body = await read('/api/customers?search=quarzSAND');

      expect(body.customers.map((c: { name: string }) => c.name)).toEqual([
        'Malerbetrieb QUARZSAND',
        'Quarzsandwerk Süd',
      ]);
      expect(body.total).toBe(2);
    });

    it('all authenticated users can read (worker included)', async () => {
      const res = await authGet(workerToken, '/api/customers');

      expect(res.statusCode).toBe(200);
      expect(Array.isArray(res.json().customers)).toBe(true);
    });
  });

  // ---------------------------------------------------------------
  // Get customer includes the archived-project count
  // ---------------------------------------------------------------
  describe('Get single customer', () => {
    it('returns the full customer object', async () => {
      const res = await authGet(ownerToken, `/api/customers/${createdCustomerId}`);

      expect(res.statusCode).toBe(200);

      const customer = res.json();
      expect(customer.id).toBe(createdCustomerId);
      expect(customer.name).toBe('Familie Testmann');
    });

    it('returns 404 for non-existent customer', async () => {
      const res = await authGet(ownerToken, '/api/customers/00000000-0000-0000-0000-000000000000');

      expect(res.statusCode).toBe(404);

      const body = res.json();
      expect(body.code).toBe('NOT_FOUND');
    });

    // Feeds the warning of AC-534. An active project must not count.
    it('AC-534: returns archivedProjectCount reflecting soft-deleted projects', async () => {
      const createRes = await authPost(ownerToken, '/api/customers', {
        name: 'Counts Fixture',
      });
      const countsCustomerId = createRes.json().id as string;

      for (const [number, archived] of [
        ['COUNTS-ACTIVE', false],
        ['COUNTS-ARCHIVED-1', true],
        ['COUNTS-ARCHIVED-2', true],
      ] as const) {
        const res = await authPost(ownerToken, '/api/projects', {
          number,
          title: 'Zählung',
          customerId: countsCustomerId,
        });
        expect(res.statusCode).toBe(201);
        if (archived) await authDelete(ownerToken, `/api/projects/${res.json().id}`);
      }

      const getRes = await authGet(ownerToken, `/api/customers/${countsCustomerId}`);
      expect(getRes.statusCode).toBe(200);
      const customer = getRes.json();
      expect(customer.archivedProjectCount).toBe(2);
    });
  });

  // ---------------------------------------------------------------
  // Delete customer
  // ---------------------------------------------------------------
  describe('Delete customer', () => {
    it('AC-92: rejects deletion when projects reference the customer', async () => {
      // Create a project referencing the customer
      const projectRes = await authPost(ownerToken, '/api/projects', {
        number: 'DEL-TEST-001',
        title: 'Deletion Test Project',
        customerId: createdCustomerId,
      });
      expect(projectRes.statusCode).toBe(201);

      const res = await authDelete(ownerToken, `/api/customers/${createdCustomerId}`);

      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('CONFLICT');

      // Refused means nothing changed: the customer and its project remain.
      const customer = await authGet(ownerToken, `/api/customers/${createdCustomerId}`);
      expect(customer.statusCode).toBe(200);
      const project = await authGet(ownerToken, `/api/projects/${projectRes.json().id}`);
      expect(project.statusCode).toBe(200);
    });

    // The trigger stands in for a project that arrives between the check for
    // active projects and the DELETE.
    it('AC-92: rejects deletion when a project appears during the delete', async () => {
      const customerRes = await authPost(ownerToken, '/api/customers', { name: 'Wettlauf' });
      const customerId = customerRes.json().id as string;
      const { pool } = createDatabase();
      try {
        // DDL takes no bind parameters; the id is a uuid this test minted.
        await pool.query(`
          CREATE FUNCTION test_race_project() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            INSERT INTO projects (number, title, customer_id) VALUES ('RACE-001', 'x', OLD.id);
            RETURN OLD;
          END $$;
          CREATE TRIGGER test_race_project BEFORE DELETE ON customers
          FOR EACH ROW WHEN (OLD.id = '${customerId}') EXECUTE FUNCTION test_race_project();
        `);
        const res = await authDelete(ownerToken, `/api/customers/${customerId}`);
        expect(res.statusCode).toBe(409);
        expect(res.json().message).toBe(STRINGS.customers.hasProjects);
      } finally {
        await pool.query(`
          DROP TRIGGER IF EXISTS test_race_project ON customers;
          DROP FUNCTION IF EXISTS test_race_project();
        `);
        await pool.end();
      }
    });

    it('AC-530: deletes customer with no projects', async () => {
      // Create a fresh customer with no projects
      const createRes = await authPost(ownerToken, '/api/customers', {
        name: 'Zum Löschen',
      });
      expect(createRes.statusCode).toBe(201);
      const deleteId = createRes.json().id;

      const res = await authDelete(ownerToken, `/api/customers/${deleteId}`);

      expect(res.statusCode).toBe(204);

      // Verify it's gone
      const getRes = await authGet(ownerToken, `/api/customers/${deleteId}`);
      expect(getRes.statusCode).toBe(404);
    });

    it('returns 404 for non-existent customer', async () => {
      const res = await authDelete(
        ownerToken,
        '/api/customers/00000000-0000-0000-0000-000000000000',
      );

      expect(res.statusCode).toBe(404);
      expect(res.json().code).toBe('NOT_FOUND');
    });
  });

  describe('List order and search', () => {
    // Each column orders the first three differently, so a sort by another
    // column shows. The last one has no value but its name.
    const ROWS = [
      { name: 'Sortiert A', phone: '3', email: 'c@x.de', address: ['Weg 2', '50003', 'Bonn'] },
      { name: 'Sortiert B', phone: '1', email: 'b@x.de', address: ['Weg 1', '50002', 'Celle'] },
      { name: 'Sortiert C', phone: '2', email: 'a@x.de', address: ['Weg 3', '50001', 'Aachen'] },
      { name: 'Sortiert D' },
    ];
    beforeAll(async () => {
      for (const { address, ...row } of ROWS) {
        const [street, zip, city] = address ?? [];
        await create({ ...row, address: address ? { street, zip, city } : null });
      }
    });

    it.each([
      ['name', 'asc', 'ABCD'],
      ['name', 'desc', 'DCBA'],
      ['phone', 'asc', 'BCAD'],
      ['phone', 'desc', 'ACBD'],
      ['email', 'asc', 'CBAD'],
      ['email', 'desc', 'ABCD'],
      ['city', 'asc', 'CABD'],
      ['city', 'desc', 'BACD'],
    ])('AC-869: sorts by %s %s, empty values last', async (sortBy, sortDir, order) => {
      const body = await read(`/api/customers?search=Sortiert&sortBy=${sortBy}&sortDir=${sortDir}`);

      expect(body.customers.map((c: { name: string }) => c.name.at(-1)).join('')).toBe(order);
    });

    // Fastify maps querystring schema violations to 422 via the project's
    // error handler (server/app.ts). 422 is the right status — the
    // request was syntactically valid, it just carried a value the route
    // refuses.
    it('rejects unknown sortBy column with 422', async () => {
      const res = await authGet(ownerToken, '/api/customers?sortBy=notes&sortDir=asc');
      expect(res.statusCode).toBe(422);
    });

    it('rejects invalid sortDir with 422', async () => {
      const res = await authGet(ownerToken, '/api/customers?sortBy=name&sortDir=sideways');
      expect(res.statusCode).toBe(422);
    });

    // LIKE-pattern metacharacters (`%`, `_`, `\`) and quote / semicolon
    // shapes are escaped at the repository boundary (`escapeLike`) so
    // user input is treated as literal text. Without escape, `%` and `_`
    // would expand the wildcard space and a malicious `'); DROP …`
    // would never reach the SQL — drizzle's tagged-template still binds
    // the value — but the escape contract is the first line of defense.
    describe('AC-524: LIKE-pattern escape (search safety)', () => {
      it('treats % as a literal character, not a wildcard', async () => {
        const tag = `ESC-PCT-${Date.now()}`;
        const literal = `${tag}-50%-off`;
        const decoy = `${tag}-plain`;
        for (const name of [literal, decoy]) {
          const res = await authPost(ownerToken, '/api/customers', { name });
          expect(res.statusCode).toBe(201);
        }
        // Search for `%` should match only the literal-% row, not the
        // decoy. Without escaping, `%` would match every row.
        const res = await authGet(
          ownerToken,
          `/api/customers?search=${encodeURIComponent('%')}-off`,
        );
        expect(res.statusCode).toBe(200);
        const names = res.json().customers.map((c: { name: string }) => c.name);
        expect(names).toContain(literal);
        expect(names).not.toContain(decoy);
      });

      it('treats _ as a literal character, not a single-char wildcard', async () => {
        const tag = `ESC-UND-${Date.now()}`;
        const literal = `${tag}-foo_bar`;
        const decoy = `${tag}-fooXbar`;
        for (const name of [literal, decoy]) {
          const res = await authPost(ownerToken, '/api/customers', { name });
          expect(res.statusCode).toBe(201);
        }
        const res = await authGet(
          ownerToken,
          `/api/customers?search=${encodeURIComponent('foo_bar')}`,
        );
        expect(res.statusCode).toBe(200);
        const names = res.json().customers.map((c: { name: string }) => c.name);
        expect(names).toContain(literal);
        expect(names).not.toContain(decoy);
      });

      it('treats \\ as a literal character', async () => {
        const tag = `ESC-BS-${Date.now()}`;
        const literal = `${tag}-back\\slash`;
        const res = await authPost(ownerToken, '/api/customers', { name: literal });
        expect(res.statusCode).toBe(201);
        const search = await authGet(
          ownerToken,
          `/api/customers?search=${encodeURIComponent('back\\slash')}`,
        );
        expect(search.statusCode).toBe(200);
        const names = search.json().customers.map((c: { name: string }) => c.name);
        expect(names).toContain(literal);
      });

      it('AC-787: treats SQL-injection-shaped input as plain text', async () => {
        const tag = `ESC-SQLI-${Date.now()}`;
        const literal = `${tag}-'); DROP TABLE customers; --`;
        const createRes = await authPost(ownerToken, '/api/customers', { name: literal });
        expect(createRes.statusCode).toBe(201);
        const res = await authGet(
          ownerToken,
          `/api/customers?search=${encodeURIComponent("'); DROP TABLE")}`,
        );
        expect(res.statusCode).toBe(200);
        const names = res.json().customers.map((c: { name: string }) => c.name);
        expect(names).toContain(literal);
      });
    });

    // `customers.name` is notNull but not unique, so ties on the primary
    // sort column would otherwise leave pagination order to the planner.
    // The repo appends `, id ASC` as a stable tiebreaker.
    it('produces deterministic pagination when name ties', async () => {
      const tag = `SORT-TIE-${Date.now()}`;
      const duplicateName = `${tag}-Same`;
      const createdIds: string[] = [];
      for (let i = 0; i < 3; i++) {
        const res = await authPost(ownerToken, '/api/customers', { name: duplicateName });
        expect(res.statusCode).toBe(201);
        createdIds.push(res.json().id as string);
      }

      const page1 = await authGet(
        ownerToken,
        `/api/customers?search=${tag}&sortBy=name&sortDir=asc&limit=1&offset=0`,
      );
      const page2 = await authGet(
        ownerToken,
        `/api/customers?search=${tag}&sortBy=name&sortDir=asc&limit=1&offset=1`,
      );
      const page3 = await authGet(
        ownerToken,
        `/api/customers?search=${tag}&sortBy=name&sortDir=asc&limit=1&offset=2`,
      );

      const ids = [
        page1.json().customers[0].id,
        page2.json().customers[0].id,
        page3.json().customers[0].id,
      ];
      expect(new Set(ids).size).toBe(3);
      const sortedById = [...createdIds].sort();
      expect(ids).toEqual(sortedById);

      // A second pass over the same query returns the same order — the
      // tiebreaker is stable, not just deterministic for one snapshot.
      const repeat1 = await authGet(
        ownerToken,
        `/api/customers?search=${tag}&sortBy=name&sortDir=asc&limit=1&offset=0`,
      );
      expect(repeat1.json().customers[0].id).toBe(ids[0]);
    });
  });
});
