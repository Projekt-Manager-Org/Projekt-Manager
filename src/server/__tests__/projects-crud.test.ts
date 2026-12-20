/**
 * API integration tests: project create and update (verification.md §15.12).
 * Runs against a real test database via Fastify inject (no network).
 */

import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import {
  startApp,
  stopApp,
  login,
  authGet,
  authPost,
  authPatch,
  authDelete,
  createTestUserSession,
  deactivateUser,
} from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';

describe('Project CRUD Operations', () => {
  let ownerToken: string;
  let workerToken: string;

  /** A customer ID obtained from the seeded data, used for project creation. */
  let seededCustomerId: string;

  /** Tracks IDs of projects created during tests, for cross-test references. */
  let createdProjectId: string;

  beforeAll(async () => {
    await startApp();
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    workerToken = await login(SEED_USERS.worker1.username, SEED_DEFAULT_PASSWORD);

    // Obtain a customer ID from the seeded data. The customer list endpoint
    // must be available for this to work — if it's not yet implemented, these
    // tests will fail at setup (which is the correct TDD signal).
    const customerRes = await authGet(ownerToken, '/api/customers');
    const customers = customerRes.json().customers ?? customerRes.json().data;
    if (Array.isArray(customers) && customers.length > 0) {
      seededCustomerId = customers[0].id;
    }
  });

  afterAll(async () => {
    await stopApp();
  });

  // ---------------------------------------------------------------
  // AC-475: Create project with valid fields → first workflow state
  // AC-475 [crit]
  // ---------------------------------------------------------------
  describe('AC-475: Create project', () => {
    it('stores the project in the first workflow state', async () => {
      const res = await authPost(ownerToken, '/api/projects', {
        number: 'CRUD-001',
        title: 'Fassadenanstrich Test',
        customerId: seededCustomerId,
      });

      expect(res.statusCode).toBe(201);
      createdProjectId = res.json().id;

      const stored = (await authGet(ownerToken, `/api/projects/${createdProjectId}`)).json();
      expect(stored.number).toBe('CRUD-001');
      expect(stored.title).toBe('Fassadenanstrich Test');
      expect(stored.customerId).toBe(seededCustomerId);
      expect(stored.status).toBe('anfrage');
    });

    it('AC-576: requires project:create permission — worker is rejected', async () => {
      const res = await authPost(workerToken, '/api/projects', {
        number: 'CRUD-DENIED',
        title: 'Should Not Create',
        customerId: seededCustomerId,
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('NOT_PERMITTED');
    });
  });

  // ---------------------------------------------------------------
  // AC-476: Duplicate project number → conflict
  // AC-476 [crit]
  // ---------------------------------------------------------------
  describe('AC-476: Duplicate project number', () => {
    // The unique number caps a count by number at one, so "creates
    // nothing" is checked by the refused request's own title.
    const countWithTitle = async (title: string): Promise<number> => {
      const res = await authGet(
        ownerToken,
        `/api/projects?search=${encodeURIComponent(title)}&includeArchived=true`,
      );
      return (res.json().data as { title: string }[]).filter((p) => p.title === title).length;
    };

    it('rejects creation with an already-used number, naming it, and creates nothing', async () => {
      // CRUD-001 was created in the AC-475 test
      const title = `Duplicate Number Attempt ${Date.now()}`;
      const res = await authPost(ownerToken, '/api/projects', {
        number: 'CRUD-001',
        title,
        customerId: seededCustomerId,
      });

      expect(res.statusCode).toBe(409);

      const body = res.json();
      expect(body.code).toBe('CONFLICT');
      expect(body.message).toContain('CRUD-001');
      expect(await countWithTitle(title)).toBe(0);
    });

    it('rejects a number held by an archived project', async () => {
      const number = `AD-${Date.now()}`; // number holds at most 20 characters
      const created = await authPost(ownerToken, '/api/projects', {
        number,
        title: 'Archived number holder',
        customerId: seededCustomerId,
      });
      expect(created.statusCode).toBe(201);
      const archived = await authDelete(ownerToken, `/api/projects/${created.json().id}`);
      expect(archived.statusCode).toBe(200);

      const title = `Reuse attempt ${number}`;
      const res = await authPost(ownerToken, '/api/projects', {
        number,
        title,
        customerId: seededCustomerId,
      });

      expect(res.statusCode).toBe(409);
      expect(await countWithTitle(title)).toBe(0);
    });
  });

  // ---------------------------------------------------------------
  // AC-770 [crit]: project edits are last-write-wins
  // ---------------------------------------------------------------
  describe('AC-770: a project edit after another user changed the project', () => {
    it('applies, the later save winning', async () => {
      const officeToken = await login(SEED_USERS.office.username, SEED_DEFAULT_PASSWORD);
      // The owner loads the project; office then saves a change.
      const loaded = await authGet(ownerToken, `/api/projects/${createdProjectId}`);
      expect(loaded.statusCode).toBe(200);

      const first = await authPatch(officeToken, `/api/projects/${createdProjectId}`, {
        title: 'Titel vom Büro',
        notes: 'Notiz vom Büro',
      });
      expect(first.statusCode).toBe(200);

      // The owner saves from the state loaded before office's change.
      const second = await authPatch(ownerToken, `/api/projects/${createdProjectId}`, {
        title: 'Titel vom Inhaber',
      });
      expect(second.statusCode).toBe(200);

      const after = (await authGet(ownerToken, `/api/projects/${createdProjectId}`)).json();
      expect(after.title).toBe('Titel vom Inhaber');
      expect(after.notes).toBe('Notiz vom Büro');
    });

    it('applies a dates edit, the later save winning', async () => {
      const officeToken = await login(SEED_USERS.office.username, SEED_DEFAULT_PASSWORD);
      const loaded = await authGet(ownerToken, `/api/projects/${createdProjectId}`);
      expect(loaded.statusCode).toBe(200);

      const first = await authPatch(officeToken, `/api/projects/${createdProjectId}/dates`, {
        plannedStart: '2026-06-01',
        plannedEnd: '2026-06-10',
      });
      expect(first.statusCode).toBe(200);

      // The owner saves from the state loaded before office's change.
      const second = await authPatch(ownerToken, `/api/projects/${createdProjectId}/dates`, {
        plannedEnd: '2026-06-20',
      });
      expect(second.statusCode).toBe(200);

      const after = (await authGet(ownerToken, `/api/projects/${createdProjectId}`)).json();
      expect(after.plannedStart).toContain('2026-06-01');
      expect(after.plannedEnd).toContain('2026-06-20');
    });

    it('applies an assigned-workers edit, the later save winning', async () => {
      const officeToken = await login(SEED_USERS.office.username, SEED_DEFAULT_PASSWORD);
      const workerId = (await authGet(workerToken, '/api/auth/me')).json().user.id as string;
      const loaded = await authGet(ownerToken, `/api/projects/${createdProjectId}`);
      expect(loaded.statusCode).toBe(200);

      const first = await authPatch(officeToken, `/api/projects/${createdProjectId}`, {
        assignedWorkerIds: [workerId],
      });
      expect(first.statusCode).toBe(200);

      // The owner saves from the state loaded before office's change.
      const second = await authPatch(ownerToken, `/api/projects/${createdProjectId}`, {
        assignedWorkerIds: [],
      });
      expect(second.statusCode).toBe(200);

      const after = (await authGet(ownerToken, `/api/projects/${createdProjectId}`)).json();
      expect(after.assignedWorkers ?? []).toEqual([]);
    });
  });

  // ---------------------------------------------------------------
  // AC-812: newly assigning a user who is not an active worker is refused
  // ---------------------------------------------------------------
  describe('AC-812: only active workers can be newly assigned', () => {
    const userIdOf = async (username: string): Promise<string> => {
      const res = await authGet(ownerToken, '/api/users');
      const users = res.json().users as { id: string; username: string }[];
      return users.find((u) => u.username === username)!.id;
    };
    const storedWorkerIds = async (projectId: string): Promise<string[]> => {
      const res = await authGet(ownerToken, `/api/projects/${projectId}`);
      const workers = res.json().assignedWorkers as { userId: string }[] | null;
      return (workers ?? []).map((w) => w.userId).sort();
    };
    const countWithTitle = async (title: string): Promise<number> => {
      const res = await authGet(
        ownerToken,
        `/api/projects?search=${encodeURIComponent(title)}&includeArchived=true`,
      );
      return (res.json().data as { title: string }[]).filter((p) => p.title === title).length;
    };

    const notAssignable = async (): Promise<[string, string][]> => [
      ['an office user', await userIdOf(SEED_USERS.office.username)],
      ['a deactivated worker', await userIdOf(SEED_USERS.inactive.username)],
      ['an unknown user', '00000000-0000-0000-0000-000000000000'],
    ];

    it('refuses a create naming a user who is not an active worker, and creates nothing', async () => {
      for (const [label, userId] of await notAssignable()) {
        const title = `Not assignable ${label} ${Date.now()}`;
        const res = await authPost(ownerToken, '/api/projects', {
          number: `W-${Date.now()}`,
          title,
          customerId: seededCustomerId,
          assignedWorkerIds: [userId],
        });

        expect(res.statusCode, label).toBe(422);
        expect(res.json().code, label).toBe('VALIDATION_ERROR');
        expect(await countWithTitle(title), label).toBe(0);
      }
    });

    it('refuses an update adding a user who is not an active worker, and changes nothing', async () => {
      const before = await storedWorkerIds(createdProjectId);
      for (const [label, userId] of await notAssignable()) {
        const res = await authPatch(ownerToken, `/api/projects/${createdProjectId}`, {
          assignedWorkerIds: [...before, userId],
        });

        expect(res.statusCode, label).toBe(422);
        expect(res.json().code, label).toBe('VALIDATION_ERROR');
        expect(await storedWorkerIds(createdProjectId), label).toEqual(before);
      }
    });

    it('accepts an update keeping an assigned worker deactivated since: not newly assigned', async () => {
      const { userId: laterInactive } = await createTestUserSession({ roles: ['worker'] });
      const worker1Id = await userIdOf(SEED_USERS.worker1.username);
      const assigned = await authPatch(ownerToken, `/api/projects/${createdProjectId}`, {
        assignedWorkerIds: [laterInactive],
      });
      expect(assigned.statusCode).toBe(200);
      await deactivateUser(laterInactive);

      const res = await authPatch(ownerToken, `/api/projects/${createdProjectId}`, {
        assignedWorkerIds: [laterInactive, worker1Id],
      });

      expect(res.statusCode).toBe(200);
      expect(await storedWorkerIds(createdProjectId)).toEqual([laterInactive, worker1Id].sort());
    });
  });

  describe('AC-813: deactivating an assigned worker', () => {
    it('keeps them assigned', async () => {
      const { userId: workerId } = await createTestUserSession({ roles: ['worker'] });
      const assigned = await authPatch(ownerToken, `/api/projects/${createdProjectId}`, {
        assignedWorkerIds: [workerId],
      });
      expect(assigned.statusCode).toBe(200);

      const deactivated = await authPost(ownerToken, `/api/users/${workerId}/deactivate`, {});
      expect(deactivated.statusCode).toBe(200);

      const stored = (await authGet(ownerToken, `/api/projects/${createdProjectId}`)).json();
      const workers = (stored.assignedWorkers ?? []) as { userId: string }[];
      expect(workers.map((w) => w.userId)).toEqual([workerId]);
    });
  });

  // ---------------------------------------------------------------
  // The server half of an edit: it stores the sent field and leaves the
  // rest. What the forms send is tested with each form (component).
  // ---------------------------------------------------------------
  describe('an edit is stored and changes nothing else', () => {
    const SITE = { street: 'Goethestr. 18', zip: '51103', city: 'Köln' };
    let projectId: string;
    let worker1: string;
    let worker2: string;

    beforeAll(async () => {
      worker1 = (await createTestUserSession({ roles: ['worker'] })).userId;
      worker2 = (await createTestUserSession({ roles: ['worker'] })).userId;
    });

    // Every editable field is set, so an edit that wipes another one shows.
    beforeEach(async () => {
      const res = await authPost(ownerToken, '/api/projects', {
        number: `E-${randomUUID().slice(0, 18)}`,
        title: 'Vor der Änderung',
        customerId: seededCustomerId,
        siteAddress: SITE,
        plannedStart: '2027-03-10',
        plannedEnd: '2027-03-20',
        estimatedValue: 5000,
        notes: 'Gerüst bestellt',
        assignedWorkerIds: [worker1],
      });
      expect(res.statusCode).toBe(201);
      projectId = res.json().id;
    });

    const read = async (): Promise<Record<string, unknown>> => {
      const { updatedAt: _updatedAt, ...project } = (
        await authGet(ownerToken, `/api/projects/${projectId}`)
      ).json();
      return {
        ...project,
        assignedWorkers: ((project.assignedWorkers ?? []) as { userId: string }[])
          .map((w) => w.userId)
          .sort(),
      };
    };

    const expectStored = async (
      path: string,
      edit: Record<string, unknown>,
      stored: Record<string, unknown> = edit,
    ) => {
      const before = await read();
      expect(before, 'the edit changes something').not.toMatchObject(stored);
      const res = await authPatch(ownerToken, `/api/projects/${projectId}${path}`, edit);
      expect(res.statusCode).toBe(200);
      expect(await read()).toEqual({ ...before, ...stored });
    };

    it.each([
      ['', { title: 'Neuer Titel' }],
      ['', { estimatedValue: 1234.5 }],
      ['', { estimatedValue: null }],
      ['', { notes: 'Neue Notiz' }],
      ['', { notes: null }],
      ['/dates', { plannedStart: '2027-03-01' }],
      ['/dates', { plannedEnd: '2027-03-25' }],
      ['/dates', { plannedEnd: null }],
      ['/dates', { plannedStart: null, plannedEnd: null }],
    ])('AC-480: PATCH %s %j', async (path, edit) => {
      await expectStored(path, edit);
    });

    it('AC-481: a new set of assigned workers', async () => {
      const added = [worker1, worker2].sort();
      await expectStored('', { assignedWorkerIds: added }, { assignedWorkers: added });
      await expectStored('', { assignedWorkerIds: [worker2] }, { assignedWorkers: [worker2] });
    });

    it('AC-484: an entered site address', async () => {
      await expectStored('', {
        siteAddress: { street: 'Hafenstr. 2', zip: '50668', city: 'Köln' },
      });
    });

    it('AC-483: no site address', async () => {
      await expectStored('', { siteAddress: null });
    });
  });

  // ---------------------------------------------------------------
  // Update rejects status and number changes (status: AC-459;
  // number: data-model.md §5.1 "immutable")
  // ---------------------------------------------------------------
  describe('Update rejects status/number', () => {
    it('refuses a status change via update (AC-516)', async () => {
      const res = await authPatch(ownerToken, `/api/projects/${createdProjectId}`, {
        status: 'erledigt',
      });

      expect(res.statusCode).toBe(422);
      const getRes = await authGet(ownerToken, `/api/projects/${createdProjectId}`);
      expect(getRes.json().status).toBe('anfrage');
    });

    it('refuses a number change via update (AC-516)', async () => {
      const res = await authPatch(ownerToken, `/api/projects/${createdProjectId}`, {
        number: 'CHANGED-999',
      });

      expect(res.statusCode).toBe(422);
      const getRes = await authGet(ownerToken, `/api/projects/${createdProjectId}`);
      expect(getRes.json().number).toBe('CRUD-001');
    });
  });

  // ---------------------------------------------------------------
  // data-model.md §5.1 field table: input it rules out is refused as a
  // validation error and changes nothing
  // ---------------------------------------------------------------
  describe('#600: input outside the §5.1 field table is refused', () => {
    const expectValidationError = (res: { statusCode: number; json: () => { code: string } }) => {
      expect(res.statusCode).toBe(422);
      expect(res.json().code).toBe('VALIDATION_ERROR');
    };

    const projectExists = async (number: string): Promise<boolean> => {
      const res = await authGet(
        ownerToken,
        `/api/projects?search=${encodeURIComponent(number)}&includeArchived=true`,
      );
      return (res.json().data as { number: string }[]).some((p) => p.number === number);
    };

    /** Own fixture, so each PATCH case stands alone under a filtered run. */
    let fixtureId: string;

    beforeAll(async () => {
      const res = await authPost(ownerToken, '/api/projects', {
        number: 'BOUND-FIXTURE',
        title: 'Grenzwert-Fixture',
        customerId: seededCustomerId,
        estimatedValue: 100,
      });
      expect(res.statusCode).toBe(201);
      fixtureId = res.json().id;
    });

    it('refuses a customerId change via update (immutable)', async () => {
      const customers = (await authGet(ownerToken, '/api/customers')).json().customers as {
        id: string;
      }[];
      const otherCustomerId = customers.find((c) => c.id !== seededCustomerId)!.id;
      const before = (await authGet(ownerToken, `/api/projects/${fixtureId}`)).json();

      const res = await authPatch(ownerToken, `/api/projects/${fixtureId}`, {
        customerId: otherCustomerId,
        title: 'Kundenwechsel',
      });

      expectValidationError(res);
      const after = (await authGet(ownerToken, `/api/projects/${fixtureId}`)).json();
      expect(after.customerId).toBe(before.customerId);
      expect(after.title).toBe(before.title);
    });

    it('refuses an assigned worker listed twice on create and update', async () => {
      const workerId = (await authGet(workerToken, '/api/auth/me')).json().user.id as string;
      const number = 'DUP-WORKER';
      const created = await authPost(ownerToken, '/api/projects', {
        number,
        title: 'Doppelter Mitarbeiter',
        customerId: seededCustomerId,
        assignedWorkerIds: [workerId, workerId],
      });
      expectValidationError(created);
      expect(await projectExists(number)).toBe(false);

      const before = (await authGet(ownerToken, `/api/projects/${fixtureId}`)).json();
      const updated = await authPatch(ownerToken, `/api/projects/${fixtureId}`, {
        assignedWorkerIds: [workerId, workerId],
      });
      expectValidationError(updated);
      const after = (await authGet(ownerToken, `/api/projects/${fixtureId}`)).json();
      expect(after.assignedWorkers).toEqual(before.assignedWorkers);
    });

    // The create defines no `status`: a project starts in the first state
    // (AC-475) and changes state only by transition (data-model.md §5.1).
    it('AC-516: refuses a status on create', async () => {
      const res = await authPost(ownerToken, '/api/projects', {
        number: 'BOUND-STATUS',
        title: 'Startet nicht im ersten Zustand',
        customerId: seededCustomerId,
        status: 'geplant',
      });

      expectValidationError(res);
      expect(await projectExists('BOUND-STATUS')).toBe(false);
    });

    it('refuses a blank number or title on create, and a blank title on update', async () => {
      const blankNumber = await authPost(ownerToken, '/api/projects', {
        number: '   ',
        title: 'Leere Nummer',
        customerId: seededCustomerId,
      });
      expectValidationError(blankNumber);
      expect(await projectExists('   ')).toBe(false);

      const blankTitle = await authPost(ownerToken, '/api/projects', {
        number: 'BOUND-BLANK',
        title: ' \t',
        customerId: seededCustomerId,
      });
      expectValidationError(blankTitle);
      expect(await projectExists('BOUND-BLANK')).toBe(false);

      const before = (await authGet(ownerToken, `/api/projects/${fixtureId}`)).json();
      const patch = await authPatch(ownerToken, `/api/projects/${fixtureId}`, { title: '  ' });
      expectValidationError(patch);
      const after = (await authGet(ownerToken, `/api/projects/${fixtureId}`)).json();
      expect(after.title).toBe(before.title);
    });

    it('refuses a number over 20 characters; accepts exactly 20', async () => {
      const atLimit = 'BOUND-NUMBER-0000021';
      expect(`${atLimit}X`).toHaveLength(21);
      const res = await authPost(ownerToken, '/api/projects', {
        number: `${atLimit}X`,
        title: 'Zu lange Nummer',
        customerId: seededCustomerId,
      });
      expectValidationError(res);
      expect(await projectExists(`${atLimit}X`)).toBe(false);

      const ok = await authPost(ownerToken, '/api/projects', {
        number: atLimit,
        title: 'Nummer mit 20 Zeichen',
        customerId: seededCustomerId,
      });
      expect(ok.statusCode).toBe(201);
    });

    it('refuses a title over 500 characters on create and update', async () => {
      const title = 'T'.repeat(501);
      const res = await authPost(ownerToken, '/api/projects', {
        number: 'BOUND-TITLE',
        title,
        customerId: seededCustomerId,
      });
      expectValidationError(res);
      expect(await projectExists('BOUND-TITLE')).toBe(false);

      const before = (await authGet(ownerToken, `/api/projects/${fixtureId}`)).json();
      const patch = await authPatch(ownerToken, `/api/projects/${fixtureId}`, { title });
      expectValidationError(patch);
      const after = (await authGet(ownerToken, `/api/projects/${fixtureId}`)).json();
      expect(after.title).toBe(before.title);
    });

    it.each([
      { tag: 'POS', estimatedValue: 1e10 },
      { tag: 'ROUND', estimatedValue: 9999999999.995 },
      { tag: 'NEG', estimatedValue: -1e10 },
    ])(
      'refuses an estimatedValue of $estimatedValue (over 10 integer digits) on create and update',
      async ({ tag, estimatedValue }) => {
        const number = `BOUND-EV-${tag}`;
        const res = await authPost(ownerToken, '/api/projects', {
          number,
          title: 'Zu hoher Wert',
          customerId: seededCustomerId,
          estimatedValue,
        });
        expectValidationError(res);
        expect(await projectExists(number)).toBe(false);

        const before = (await authGet(ownerToken, `/api/projects/${fixtureId}`)).json();
        const patch = await authPatch(ownerToken, `/api/projects/${fixtureId}`, {
          estimatedValue,
        });
        expectValidationError(patch);
        const after = (await authGet(ownerToken, `/api/projects/${fixtureId}`)).json();
        expect(after.estimatedValue).toBe(before.estimatedValue);
      },
    );

    it('accepts the largest estimatedValue with 10 integer digits', async () => {
      const res = await authPost(ownerToken, '/api/projects', {
        number: 'BOUND-EV-MAX',
        title: 'Höchster Wert',
        customerId: seededCustomerId,
        estimatedValue: 9999999999.99,
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().estimatedValue).toBe(9999999999.99);
    });

    const SITE_AT_LIMIT = { street: 's'.repeat(200), zip: 'z'.repeat(20), city: 'c'.repeat(200) };

    it.each([
      { field: 'street', siteAddress: { ...SITE_AT_LIMIT, street: 's'.repeat(201) } },
      { field: 'zip', siteAddress: { ...SITE_AT_LIMIT, zip: 'z'.repeat(21) } },
      { field: 'city', siteAddress: { ...SITE_AT_LIMIT, city: 'c'.repeat(201) } },
    ])(
      'refuses a siteAddress $field over its limit on create and update',
      async ({ field, siteAddress }) => {
        const number = `BOUND-SITE-${field}`;
        const res = await authPost(ownerToken, '/api/projects', {
          number,
          title: 'Zu lange Baustelle',
          customerId: seededCustomerId,
          siteAddress,
        });
        expectValidationError(res);
        expect(await projectExists(number)).toBe(false);

        const before = (await authGet(ownerToken, `/api/projects/${fixtureId}`)).json();
        const patch = await authPatch(ownerToken, `/api/projects/${fixtureId}`, { siteAddress });
        expectValidationError(patch);
        const after = (await authGet(ownerToken, `/api/projects/${fixtureId}`)).json();
        expect(after.siteAddress).toEqual(before.siteAddress);
      },
    );

    it('accepts a siteAddress at its limits', async () => {
      const res = await authPost(ownerToken, '/api/projects', {
        number: 'BOUND-SITE-MAX',
        title: 'Längste Baustelle',
        customerId: seededCustomerId,
        siteAddress: SITE_AT_LIMIT,
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().siteAddress).toEqual(SITE_AT_LIMIT);
    });
  });

  // ---------------------------------------------------------------
  // AC-497: Soft-delete project
  // AC-497 [crit]
  // ---------------------------------------------------------------
  describe('Archive (soft-delete)', () => {
    /** A project created specifically for deletion testing. */
    let deleteTargetId: string;

    beforeAll(async () => {
      const res = await authPost(ownerToken, '/api/projects', {
        number: 'CRUD-DEL',
        title: 'To Be Deleted',
        customerId: seededCustomerId,
      });
      deleteTargetId = res.json().id;
    });

    it('AC-497: an archived project leaves the default project list', async () => {
      const res = await authDelete(ownerToken, `/api/projects/${deleteTargetId}`);
      expect(res.statusCode).toBe(200);

      // Board, calendar and project list all read this default list.
      const listRes = await authGet(ownerToken, '/api/projects');
      const projects = listRes.json().data;
      const found = projects.find((p: Record<string, unknown>) => p.id === deleteTargetId);
      expect(found).toBeUndefined();
    });

    it('AC-576: requires project:delete permission — worker is rejected', async () => {
      // Create another project to try deleting with insufficient permissions
      const createRes = await authPost(ownerToken, '/api/projects', {
        number: 'CRUD-DEL2',
        title: 'Worker Cannot Delete',
        customerId: seededCustomerId,
      });
      const targetId = createRes.json().id;

      const res = await authDelete(workerToken, `/api/projects/${targetId}`);

      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('NOT_PERMITTED');
    });
  });
});
