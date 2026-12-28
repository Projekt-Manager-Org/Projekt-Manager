/**
 * Data integrity tests — AC-94, AC-96, AC-97, AC-99, AC-567, AC-826 and the
 * users.theme_preference CHECK.
 *
 * Verifies defense-in-depth constraints identified by the data integrity
 * audit: optimistic locking on transitions, soft-delete immutability,
 * DB-level CHECK constraints, FK integrity on audit columns, and atomic
 * project creation. Also pins the users.theme_preference CHECK constraint
 * (defense in depth for the data-model.md §5.3 value set).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createDatabase } from '../db/connection.js';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { seed } from '../seed.js';
import { eq, like, sql } from 'drizzle-orm';
import { projects, customers, users } from '../db/schema.js';
import type { Database } from '../db/connection.js';
import type pg from 'pg';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  startApp,
  stopApp,
  login,
  authGet,
  authPost,
  authPatch,
  authPut,
  authDelete,
  expectedVersion,
  createTestUserSession,
  getDb,
  failProjectWorkerInsertsFor,
} from '../../test/api-helpers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.resolve(__dirname, '../db/migrations');

// ---------------------------------------------------------------
// AC-826: Soft-deleted projects are immutable via API
// ---------------------------------------------------------------
describe('AC-826: Mutations on soft-deleted projects', () => {
  let token: string;
  let deletedProjectId: string;
  let archivedSnapshot: unknown;

  beforeAll(async () => {
    await startApp();
    token = await login('inhaber', 'changeme');

    // Find a project that can be soft-deleted
    const listRes = await authGet(token, '/api/projects');
    const projectList = listRes.json().data;
    // Pick a project in a non-terminal state that we can sacrifice
    const target = projectList.find((p: Record<string, unknown>) => p.status === 'angebot');
    expect(target).toBeDefined();
    deletedProjectId = target.id;

    // Soft-delete it
    const delRes = await authDelete(token, `/api/projects/${deletedProjectId}`);
    expect(delRes.statusCode).toBe(200);

    // Confirm it's archived. GET returns the archived
    // row as a regular 200 with `deleted: true` so the UI can render a
    // read-only preview. AC-826 still holds — subsequent mutation attempts
    // continue to return 404 via the mutation-path repository (verified
    // by the transition / date / PATCH tests below).
    const after = await authGet(token, `/api/projects/${deletedProjectId}`);
    expect(after.statusCode).toBe(200);
    expect(after.json().deleted).toBe(true);
    archivedSnapshot = after.json();
  });

  afterAll(async () => {
    await stopApp();
  });

  it('AC-826: transition on a soft-deleted project returns 404', async () => {
    const res = await authPost(token, `/api/projects/${deletedProjectId}/transition/forward`, {
      expectedStatus: 'angebot',
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('NOT_FOUND');
  });

  it('AC-763: a stale transition on a soft-deleted project reports not found, not the conflict', async () => {
    // `angebot` is the state it was archived in; a stale client still holds `anfrage`.
    const res = await authPost(token, `/api/projects/${deletedProjectId}/transition/forward`, {
      expectedStatus: 'anfrage',
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('NOT_FOUND');
    expect((await authGet(token, `/api/projects/${deletedProjectId}`)).json()).toEqual(
      archivedSnapshot,
    );
  });

  it('AC-826: backward transition on a soft-deleted project returns 404', async () => {
    const res = await authPost(token, `/api/projects/${deletedProjectId}/transition/backward`, {
      expectedStatus: 'angebot',
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('NOT_FOUND');
  });

  it('AC-826: date update on a soft-deleted project returns 404', async () => {
    const res = await authPatch(token, `/api/projects/${deletedProjectId}/dates`, {
      plannedStart: '2026-09-01',
      plannedEnd: '2026-09-15',
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('NOT_FOUND');
  });

  it('AC-826: PATCH update on a soft-deleted project returns 404', async () => {
    const res = await authPatch(token, `/api/projects/${deletedProjectId}`, {
      title: 'Should Not Work',
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('NOT_FOUND');
  });

  it('AC-826: worker assignment on a soft-deleted project returns 404', async () => {
    const usersRes = await authGet(token, '/api/users');
    const users = (usersRes.json() as { users: { id: string; roles: string[] }[] }).users;
    const archived = archivedSnapshot as { assignedWorkers?: { userId: string }[] };
    const assigned = new Set((archived.assignedWorkers ?? []).map((w) => w.userId));
    const worker = users.find((u) => u.roles.includes('worker') && !assigned.has(u.id));
    expect(worker).toBeDefined();

    const res = await authPatch(token, `/api/projects/${deletedProjectId}`, {
      assignedWorkerIds: [...assigned, worker!.id],
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('NOT_FOUND');
  });

  it('AC-826: archiving a soft-deleted project again returns 404', async () => {
    const res = await authDelete(token, `/api/projects/${deletedProjectId}`);
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('NOT_FOUND');
  });

  it('AC-826: the refused requests change nothing', async () => {
    const res = await authGet(token, `/api/projects/${deletedProjectId}`);
    expect(res.json()).toEqual(archivedSnapshot);
  });
});

// ---------------------------------------------------------------
// AC-94: Concurrent state transitions are rejected as conflict
// ---------------------------------------------------------------
describe('AC-94: Concurrent state transitions', () => {
  let token: string;

  beforeAll(async () => {
    await startApp();
    token = await login('inhaber', 'changeme');
  });

  afterAll(async () => {
    await stopApp();
  });

  it('AC-94: two concurrent forward transitions — one succeeds, one is rejected as conflict', async () => {
    // Pick a project in a non-terminal, non-boundary state.
    // The seed (src/server/seed/business.ts) provides 2 projects in 'beauftragt'.
    const listRes = await authGet(token, '/api/projects');
    const projectList = listRes.json().data;
    const target = projectList.find((p: Record<string, unknown>) => p.status === 'beauftragt');
    expect(target).toBeDefined();
    const projectId = target.id;

    // Both clients assert they observed status='beauftragt'. The conditional
    // UPDATE (project-transitions.ts) advances only when the stored status
    // still matches; after the first commit, the second request's predicate
    // no longer holds and the row miss is surfaced as CONFLICT. This holds
    // regardless of whether the two requests actually overlap in time —
    // unlike the prior SELECT-then-UPDATE approach, which flaked under
    // sequential execution.
    const [resA, resB] = await Promise.all([
      authPost(token, `/api/projects/${projectId}/transition/forward`, {
        expectedStatus: 'beauftragt',
      }),
      authPost(token, `/api/projects/${projectId}/transition/forward`, {
        expectedStatus: 'beauftragt',
      }),
    ]);

    // Exactly one must succeed (200), the other must conflict (409).
    const codes = [resA.statusCode, resB.statusCode].sort();
    expect(codes).toEqual([200, 409]);

    // The conflict response must use the CONFLICT error code
    // (api.md §14.4.1).
    const conflict = resA.statusCode === 409 ? resA : resB;
    expect(conflict.json().code).toBe('CONFLICT');

    // The project must have advanced exactly ONE step, not two.
    const verifyRes = await authGet(token, `/api/projects/${projectId}`);
    expect(verifyRes.statusCode).toBe(200);
    expect(verifyRes.json().status).toBe('geplant');
  });

  it('AC-94: a move back from a state the project has left is rejected as conflict', async () => {
    const list = (await authGet(token, '/api/projects')).json().data as {
      id: string;
      status: string;
    }[];
    const { id } = list.find((p) => p.status === 'geplant')!;
    const before = (await authGet(token, `/api/projects/${id}`)).json();

    const res = await authPost(token, `/api/projects/${id}/transition/backward`, {
      expectedStatus: 'in_arbeit',
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('CONFLICT');
    expect((await authGet(token, `/api/projects/${id}`)).json()).toEqual(before);
  });
});

// ---------------------------------------------------------------
// AC-96, AC-97: DB-level CHECK constraints
// ---------------------------------------------------------------
describe('AC-96/AC-97: DB CHECK constraints', () => {
  let db: Database;
  let pool: pg.Pool;
  let testCustomerId: string;

  beforeAll(async () => {
    const conn = createDatabase();
    db = conn.db;
    pool = conn.pool;
    await pool.query('SELECT 1');
    await migrate(db, { migrationsFolder });
    await seed(db, { force: true });

    const rows = await db
      .insert(customers)
      .values({ name: 'Integrity Test Kunde' })
      .returning({ id: customers.id });
    testCustomerId = rows[0]!.id;
  });

  afterAll(async () => {
    await db.delete(projects).where(eq(projects.customerId, testCustomerId));
    await db.delete(customers).where(eq(customers.id, testCustomerId));
    await pool.end();
  });

  it('AC-96: rejects INSERT with invalid status value', async () => {
    let pgError: { code?: string; constraint?: string } | null = null;
    try {
      await pool.query(
        `INSERT INTO projects (number, title, customer_id, status)
         VALUES ($1, $2, $3, $4)`,
        ['CHK-STAT-01', 'invalid status', testCustomerId, 'nonexistent_state'],
      );
    } catch (err) {
      pgError = err as { code?: string; constraint?: string };
    }

    expect(pgError).not.toBeNull();
    expect(pgError!.code).toBe('23514'); // check_violation
    expect(pgError!.constraint).toBe('projects_valid_status');
  });

  it('AC-96: accepts all valid status values', async () => {
    const validStates = [
      'anfrage',
      'angebot',
      'beauftragt',
      'geplant',
      'in_arbeit',
      'abnahme',
      'rechnung_faellig',
      'abgerechnet',
      'erledigt',
    ];
    for (let i = 0; i < validStates.length; i++) {
      await db.insert(projects).values({
        number: `CHK-VS-${i}`,
        title: `valid status: ${validStates[i]}`,
        customerId: testCustomerId,
        status: validStates[i]!,
      });
    }
  });

  it('AC-97: rejects INSERT where plannedEnd < plannedStart', async () => {
    let pgError: { code?: string; constraint?: string } | null = null;
    try {
      await pool.query(
        `INSERT INTO projects (number, title, customer_id, planned_start, planned_end)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          'CHK-DATE-01',
          'end before start',
          testCustomerId,
          '2026-06-15T00:00:00Z',
          '2026-06-01T00:00:00Z',
        ],
      );
    } catch (err) {
      pgError = err as { code?: string; constraint?: string };
    }

    expect(pgError).not.toBeNull();
    expect(pgError!.code).toBe('23514'); // check_violation
    expect(pgError!.constraint).toBe('projects_end_not_before_start');
  });

  it('AC-97: accepts equal start and end dates', async () => {
    await db.insert(projects).values({
      number: 'CHK-DATE-EQ',
      title: 'same day project',
      customerId: testCustomerId,
      plannedStart: new Date('2026-06-15T00:00:00Z'),
      plannedEnd: new Date('2026-06-15T00:00:00Z'),
    });
  });
});

// ---------------------------------------------------------------
// AC-567: references to a deleted user
// ---------------------------------------------------------------
describe('AC-567: references to a deleted user', () => {
  let token: string;

  beforeAll(async () => {
    await startApp();
    token = await login('inhaber', 'changeme');
  });

  afterAll(async () => {
    await stopApp();
  });

  it('AC-567: every record the user created or last edited stays, its reference cleared', async () => {
    const { userId, token: userToken } = await createTestUserSession({ roles: ['owner'] });
    const create = async (path: string, body: Record<string, unknown>) => {
      const res = await authPost(userToken, path, body);
      expect(res.statusCode, res.body).toBe(201);
      return res.json().id as string;
    };
    const customerId = await create('/api/customers', { name: 'Referenz Kunde' });
    const projectId = await create('/api/projects', {
      number: 'REF-1',
      title: 'Referenz Projekt',
      customerId,
    });
    await create('/api/notification-rules', {
      eventClass: 'project.transition_forward',
      stateFilter: 'abgerechnet',
      recipientSpec: { roles: ['owner'], includeAssignedWorkers: false, userIds: [] },
      enabled: true,
    });
    const profile = await authPut(userToken, '/api/company-profile', {
      ...(await expectedVersion(userToken, '/api/company-profile')),
      companyName: 'Referenz GmbH',
      address: { street: 'Werkstr. 1', zip: '10115', city: 'Berlin' },
      taxId: '111/222/33333',
      ustId: 'DE123456789',
      iban: 'DE89370400440532013000',
      accentColor: null,
      footerText: null,
      defaultTaxMode: 'standard',
    });
    expect(profile.statusCode, profile.body).toBe(200);
    // A photo and an export need storage; the rows alone carry the reference.
    await getDb().execute(sql`
      INSERT INTO attachments
        (project_id, status, kind, label, filename, mime_type, size_bytes, original_key,
         wrapped_dek_version, created_by)
      VALUES (${projectId}, 'pending', 'photo', 'foto', 'a.jpg', 'image/jpeg', 1, 'ref/a.orig',
              1, ${userId})`);
    await getDb().execute(
      sql`INSERT INTO data_exchange_job (kind, status, created_by) VALUES ('export', 'ready', ${userId})`,
    );

    await create(`/api/projects/${projectId}/messages`, { text: 'Referenz' });

    /** Records per reference column: those naming the user, and all of them. */
    const count = async () => {
      const columns = [
        ['customers', 'created_by'],
        ['customers', 'updated_by'],
        ['projects', 'created_by'],
        ['projects', 'updated_by'],
        ['notification_rule', 'created_by'],
        ['notification_rule', 'updated_by'],
        ['company_profile', 'updated_by'],
        ['attachments', 'created_by'],
        ['project_messages', 'created_by'],
        ['data_exchange_job', 'created_by'],
        ['audit_log', 'actor_id'],
      ] as const;
      const named: Record<string, number> = {};
      const all: Record<string, number> = {};
      for (const [table, column] of columns) {
        const res = await getDb().execute(
          sql`SELECT count(*) FILTER (WHERE ${sql.identifier(column)} = ${userId})::int AS named,
                     count(*)::int AS total
              FROM ${sql.identifier(table)}`,
        );
        const row = res.rows[0] as { named: number; total: number };
        named[`${table}.${column}`] = row.named;
        all[table] = row.total;
      }
      return { named, all };
    };
    const before = await count();
    expect(Object.entries(before.named).filter(([, n]) => n === 0)).toEqual([]);

    expect((await authDelete(token, `/api/users/${userId}`)).statusCode).toBe(204);

    const after = await count();
    expect(Object.entries(after.named).filter(([, n]) => n > 0)).toEqual([]);
    // The delete itself adds its audit entry.
    expect(after.all).toEqual({ ...before.all, audit_log: before.all.audit_log! + 1 });
  });
});

// ---------------------------------------------------------------
// AC-99: a project create or edit that fails part-way
// ---------------------------------------------------------------
describe('AC-99: a project create or edit that fails part-way', () => {
  let token: string;

  beforeAll(async () => {
    await startApp();
    token = await login('inhaber', 'changeme');
  });

  afterAll(async () => {
    await stopApp();
  });

  it('AC-99: a project whose worker assignment fails is not created', async () => {
    const customerRes = await authGet(token, '/api/customers');
    const custId = customerRes.json().customers[0].id;
    const { userId: workerId } = await createTestUserSession({ roles: ['worker'] });
    const restore = await failProjectWorkerInsertsFor(workerId);

    let res;
    try {
      res = await authPost(token, '/api/projects', {
        number: 'ATOMIC-FAIL-01',
        title: 'should not persist',
        customerId: custId,
        assignedWorkerIds: [workerId],
      });
    } finally {
      await restore();
    }

    // 500: the insert failed, not a check ahead of the transaction.
    expect(res.statusCode).toBe(500);

    // The project should NOT exist in the database
    const listRes = await authGet(token, '/api/projects');
    const orphan = listRes
      .json()
      .data.find((p: Record<string, unknown>) => p.number === 'ATOMIC-FAIL-01');
    expect(orphan).toBeUndefined();
  });

  it('AC-99: a project edit whose worker assignment fails changes nothing', async () => {
    const list = (await authGet(token, '/api/projects')).json().data as { id: string }[];
    const url = `/api/projects/${list[0]!.id}`;
    const before = (await authGet(token, url)).json();
    const { userId: workerId } = await createTestUserSession({ roles: ['worker'] });
    const restore = await failProjectWorkerInsertsFor(workerId);

    let res;
    try {
      res = await authPatch(token, url, {
        title: 'should not persist',
        assignedWorkerIds: [workerId],
      });
    } finally {
      await restore();
    }

    expect(res.statusCode).toBe(500);
    expect((await authGet(token, url)).json()).toEqual(before);
  });
});

// ---------------------------------------------------------------
// users.theme_preference CHECK constraint
//
// Defense in depth — the API validator already rejects an invalid
// themePreference (covered by AC-118). But the DB is the last line:
// migrations, seeds, `psql` sessions, or any future service that
// bypasses the route layer must not be able to persist a value
// outside the allowed set. This test pins the CHECK constraint
// presence the same way AC-96 pins projects_valid_status.
// ---------------------------------------------------------------
describe('users.theme_preference CHECK constraint', () => {
  let db: Database;
  let pool: pg.Pool;

  beforeAll(async () => {
    const conn = createDatabase();
    db = conn.db;
    pool = conn.pool;
    await pool.query('SELECT 1');
    await migrate(db, { migrationsFolder });
    await seed(db, { force: true });
  });

  afterAll(async () => {
    // Cleanup: any rows created by the positive-case loop below. The
    // negative case never committed, so there is nothing to delete for
    // that. Scope the cleanup by username prefix so a regression that
    // causes the INSERT to succeed does not leave orphan rows behind.
    await db.delete(users).where(like(users.username, 'chk_theme_%'));
    await pool.end();
  });

  it("rejects direct INSERT of a user with themePreference='ultraviolet'", async () => {
    // Raw SQL so we observe the actual PG error object (the drizzle
    // `insert()` helper would still hit the constraint, but going
    // through pool.query keeps the test symmetrical with AC-96/AC-97
    // and makes the SQLSTATE + constraint name assertions load-bearing.
    let pgError: { code?: string; constraint?: string } | null = null;
    try {
      await pool.query(
        `INSERT INTO users (username, display_name, password_hash, theme_preference)
         VALUES ($1, $2, $3, $4)`,
        [
          'chk_theme_bad',
          'CHECK reject test',
          'placeholder-hash',
          // 'ultraviolet' is intentionally NOT in {'light','dark','system'}
          'ultraviolet',
        ],
      );
    } catch (err) {
      pgError = err as { code?: string; constraint?: string };
    }

    expect(pgError).not.toBeNull();
    // 23514 = check_violation — pins that this rejection came from
    // the CHECK constraint, not from a NOT NULL / type error / trigger.
    expect(pgError!.code).toBe('23514');
    // The constraint name is the contract that the migration must
    // produce. Keep the expected name aligned with data-model.md §5.3.
    expect(pgError!.constraint).toBe('users_valid_theme_preference');
  });

  it('accepts all three allowed theme_preference values', async () => {
    const validValues = ['light', 'dark', 'system'];
    for (let i = 0; i < validValues.length; i++) {
      await pool.query(
        `INSERT INTO users (username, display_name, password_hash, theme_preference)
         VALUES ($1, $2, $3, $4)`,
        [
          `chk_theme_ok_${i}`,
          `CHECK accept ${validValues[i]}`,
          'placeholder-hash',
          validValues[i]!,
        ],
      );
    }
  });
});
