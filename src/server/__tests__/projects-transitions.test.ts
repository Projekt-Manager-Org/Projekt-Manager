/**
 * API integration tests: Project state transitions.
 *
 * Runs against a real test database via Fastify inject (no network).
 *
 * All project operations require authentication. Tests use the `login` helper
 * to obtain a session token before making requests.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  startApp,
  stopApp,
  login,
  authGet,
  authPatch,
  authPost,
  seedProjectStatus,
} from '../../test/api-helpers.js';
import { WORKFLOW_ORDER } from '../../config/stateConfig.js';

describe('Project Operations — Transitions', () => {
  let token: string;

  beforeAll(async () => {
    await startApp();
    token = await login('inhaber', 'changeme');
  });

  afterAll(async () => {
    await stopApp();
  });

  // Forward-edge spot-checks (single-edge advance + updatedBy) are
  // subsumed by the full-chain test below (every forward edge) and by
  // the backward-direction updatedBy arm — both pin the same mutate()
  // stamping path. Removed under T-SSOT.

  // ---------------------------------------------------------------
  // B F-1: Mutation responses must include assignedWorkers.
  //
  // Prior to this fix, transitionForward, transitionBackward, and
  // updateDates all returned the updated project with
  // assignedWorkers: null regardless of the join-table state — the
  // catch was that toProject() defaults workers to [], which the
  // projection collapses to null. The API returns the full project
  // object after every mutation so the client
  // can update its local state without a second fetch; dropping the
  // workers silently broke that contract. The kickoff principle says
  // silent data corruption / contract violations of this class are
  // urgent regardless of whether today's frontend happens to avoid
  // tripping on them.
  // ---------------------------------------------------------------
  describe('B F-1: mutation responses include assignedWorkers', () => {
    let projectId: string;
    let workerIds: string[];

    beforeAll(async () => {
      // Look up seeded worker user IDs via /api/auth/me for each.
      const worker1Token = await login('arbeiter1', 'changeme');
      const worker2Token = await login('arbeiter2', 'changeme');
      const w1 = (await authGet(worker1Token, '/api/auth/me')).json().user;
      const w2 = (await authGet(worker2Token, '/api/auth/me')).json().user;
      workerIds = [w1.id, w2.id];

      // Get a customer ID from seeded data
      const customerRes = await authGet(token, '/api/customers');
      const customerList = customerRes.json().customers ?? customerRes.json().data;
      const custId = customerList[0].id;

      // Create a fresh project with two assigned workers — avoids depending
      // on seed shape (seed.ts does not pre-populate the project_workers
      // join table).
      const createRes = await authPost(token, '/api/projects', {
        number: 'IMP-BF1-WORKERS',
        title: 'workers-in-response regression fixture',
        customerId: custId,
        assignedWorkerIds: workerIds,
      });
      expect(createRes.statusCode).toBe(201);
      projectId = createRes.json().id;
      await seedProjectStatus(projectId, 'geplant');

      // Sanity: GET returns both workers — baseline for the mutation tests.
      const getRes = await authGet(token, `/api/projects/${projectId}`);
      const fetched = getRes.json();
      expect(Array.isArray(fetched.assignedWorkers)).toBe(true);
      expect(fetched.assignedWorkers).toHaveLength(2);
    });

    it('transitionForward response includes assignedWorkers', async () => {
      const res = await authPost(token, `/api/projects/${projectId}/transition/forward`, {
        expectedStatus: 'geplant',
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.id).toBe(projectId);
      expect(Array.isArray(body.assignedWorkers)).toBe(true);
      expect(body.assignedWorkers).toHaveLength(2);
      const returnedIds = (body.assignedWorkers as { userId: string; displayName: string }[])
        .map((w) => w.userId)
        .sort();
      expect(returnedIds).toEqual([...workerIds].sort());
    });

    it('transitionBackward response includes assignedWorkers', async () => {
      // After the forward test the project is in `in_arbeit`; move it
      // back to `geplant` for a symmetric assertion.
      const res = await authPost(token, `/api/projects/${projectId}/transition/backward`, {
        expectedStatus: 'in_arbeit',
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(Array.isArray(body.assignedWorkers)).toBe(true);
      expect(body.assignedWorkers).toHaveLength(2);
    });

    it('updateDates response includes assignedWorkers', async () => {
      const res = await authPatch(token, `/api/projects/${projectId}/dates`, {
        plannedStart: '2026-10-01',
        plannedEnd: '2026-10-15',
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(Array.isArray(body.assignedWorkers)).toBe(true);
      expect(body.assignedWorkers).toHaveLength(2);
    });
  });

  // ---------------------------------------------------------------
  // AC-459: Transition forward from erledigt is rejected
  // ---------------------------------------------------------------
  describe('AC-459: Transition forward from erledigt', () => {
    it('returns a validation error (erledigt is terminal)', async () => {
      const listRes = await authGet(token, '/api/projects');
      const projects = listRes.json().data;
      const erledigtProject = projects.find(
        (p: Record<string, unknown>) => p.status === 'erledigt',
      );
      expect(erledigtProject).toBeDefined();

      const res = await authPost(token, `/api/projects/${erledigtProject.id}/transition/forward`, {
        expectedStatus: 'erledigt',
      });

      expect(res.statusCode).toBe(422);

      const body = res.json();
      expect(body.code).toBe('VALIDATION_ERROR');
      expect(typeof body.message).toBe('string');
      expect(body.message.length).toBeGreaterThan(0);

      const after = await authGet(token, `/api/projects/${erledigtProject.id}`);
      expect(after.json().status).toBe('erledigt');
      expect(after.json().updatedAt).toBe(erledigtProject.updatedAt);
    });
  });

  // ---------------------------------------------------------------
  // AC-459: Transition backward from anfrage or erledigt is rejected
  // ---------------------------------------------------------------
  describe('AC-459: Transition backward from anfrage or erledigt', () => {
    it('returns a validation error (anfrage is the first state)', async () => {
      const listRes = await authGet(token, '/api/projects');
      const projects = listRes.json().data;
      const anfrageProject = projects.find((p: Record<string, unknown>) => p.status === 'anfrage');
      expect(anfrageProject).toBeDefined();

      const res = await authPost(token, `/api/projects/${anfrageProject.id}/transition/backward`, {
        expectedStatus: 'anfrage',
      });

      expect(res.statusCode).toBe(422);

      const body = res.json();
      expect(body.code).toBe('VALIDATION_ERROR');
      expect(typeof body.message).toBe('string');

      const after = await authGet(token, `/api/projects/${anfrageProject.id}`);
      expect(after.json().status).toBe('anfrage');
      expect(after.json().updatedAt).toBe(anfrageProject.updatedAt);
    });

    it('also rejects backward from erledigt (terminal state)', async () => {
      const listRes = await authGet(token, '/api/projects');
      const projects = listRes.json().data;
      const erledigtProject = projects.find(
        (p: Record<string, unknown>) => p.status === 'erledigt',
      );
      expect(erledigtProject).toBeDefined();

      const res = await authPost(token, `/api/projects/${erledigtProject.id}/transition/backward`, {
        expectedStatus: 'erledigt',
      });

      expect(res.statusCode).toBe(422);

      const body = res.json();
      expect(body.code).toBe('VALIDATION_ERROR');

      const after = await authGet(token, `/api/projects/${erledigtProject.id}`);
      expect(after.json().status).toBe('erledigt');
      expect(after.json().updatedAt).toBe(erledigtProject.updatedAt);
    });
  });

  // ---------------------------------------------------------------
  // Transition backward (success case): moves status back by one step.
  // ---------------------------------------------------------------
  describe('Transition backward (success)', () => {
    it('AC-458: stores geplant when a project moves back from in_arbeit', async () => {
      // Explicit setup: transition a `geplant` project forward to `in_arbeit`
      // before testing the backward path. This keeps the test independent of
      // prior test execution — the forward tests and this one share no state, so
      // reordering or `--grep` filtering cannot break this case.
      const listRes = await authGet(token, '/api/projects');
      const geplantProject = listRes
        .json()
        .data.find((p: Record<string, unknown>) => p.status === 'geplant');
      expect(geplantProject).toBeDefined();

      const fwdRes = await authPost(
        token,
        `/api/projects/${geplantProject.id}/transition/forward`,
        { expectedStatus: 'geplant' },
      );
      expect(fwdRes.statusCode).toBe(200);
      const inArbeitProject = fwdRes.json();
      expect(inArbeitProject.status).toBe('in_arbeit');

      // Now the actual assertion: backward from in_arbeit returns to geplant.
      const res = await authPost(token, `/api/projects/${inArbeitProject.id}/transition/backward`, {
        expectedStatus: 'in_arbeit',
      });

      expect(res.statusCode).toBe(200);

      const updated = res.json();
      expect(updated.id).toBe(inArbeitProject.id);
      expect(updated.status).toBe('geplant');

      const stored = await authGet(token, `/api/projects/${inArbeitProject.id}`);
      expect(stored.json().status).toBe('geplant');
    });

    it('sets updatedBy to the authenticated user', async () => {
      // Transition a project forward then backward to verify updatedBy
      const listRes = await authGet(token, '/api/projects');
      const projects = listRes.json().data;
      // Find a project that can go forward and then back
      const angebotProject = projects.find((p: Record<string, unknown>) => p.status === 'angebot');
      expect(angebotProject).toBeDefined();

      // Forward: angebot -> beauftragt
      const fwdRes = await authPost(
        token,
        `/api/projects/${angebotProject.id}/transition/forward`,
        { expectedStatus: 'angebot' },
      );
      expect(fwdRes.statusCode).toBe(200);
      expect(fwdRes.json().status).toBe('beauftragt');

      // Get the authenticated user's ID
      const meRes = await authGet(token, '/api/auth/me');
      const me = meRes.json().user;

      // Backward: beauftragt -> angebot
      const bwdRes = await authPost(
        token,
        `/api/projects/${angebotProject.id}/transition/backward`,
        { expectedStatus: 'beauftragt' },
      );
      expect(bwdRes.statusCode).toBe(200);

      const updated = bwdRes.json();
      expect(updated.status).toBe('angebot');
      expect(updated.updatedBy).toBe(me.id);
    });
  });

  // ---------------------------------------------------------------
  // Full forward chain: every edge in WORKFLOW_ORDER
  //
  // Drives a single project from `anfrage` all the way to `erledigt`,
  // asserting each intermediate state. This covers every forward edge
  // in the 9-state workflow (8 transitions) at the HTTP layer. The
  // chain does not rely on the seed having a project in every state.
  // ---------------------------------------------------------------
  describe('full workflow forward chain', () => {
    it('AC-458: stores each target state from anfrage to erledigt', async () => {
      const listRes = await authGet(token, '/api/projects');
      const projectList = listRes.json().data;
      const start = projectList.find((p: Record<string, unknown>) => p.status === 'anfrage');
      expect(start).toBeDefined();

      const currentId = start.id;
      // Walk every forward edge: each call should move the status from
      // WORKFLOW_ORDER[i] to WORKFLOW_ORDER[i+1]. The id never changes.
      for (let i = 0; i < WORKFLOW_ORDER.length - 1; i++) {
        const expectedBefore = WORKFLOW_ORDER[i]!;
        const expectedAfter = WORKFLOW_ORDER[i + 1]!;

        const res = await authPost(token, `/api/projects/${currentId}/transition/forward`, {
          expectedStatus: expectedBefore,
        });
        expect(res.statusCode).toBe(200);

        const updated = res.json();
        expect(updated.status).toBe(expectedAfter);
        expect(updated.id).toBe(currentId);

        const stored = await authGet(token, `/api/projects/${currentId}`);
        expect(stored.json().status).toBe(expectedAfter);
      }
    });
  });

  // ---------------------------------------------------------------
  // The entry date counts from the last transition, or a project that has
  // just moved shows as aged.
  // ---------------------------------------------------------------
  describe('entry date', () => {
    it.each(['forward', 'backward'])('AC-843: a move %s renews it', async (direction) => {
      const { data } = (await authGet(token, '/api/projects')).json();
      const project = data.find((p: Record<string, unknown>) => p.status === 'geplant');
      expect(project).toBeDefined();

      const before = Date.now();
      const res = await authPost(token, `/api/projects/${project.id}/transition/${direction}`, {
        expectedStatus: 'geplant',
      });
      expect(res.statusCode).toBe(200);

      const stored = (await authGet(token, `/api/projects/${project.id}`)).json();
      expect(Date.parse(stored.statusChangedAt)).toBeGreaterThanOrEqual(before);
    });
  });

  // ---------------------------------------------------------------
  // NOT_FOUND path: preserves coverage of ProjectNotFoundError at the
  // HTTP boundary. Was previously covered in project-transitions.unit.test.ts
  // (deleted in the .unit consolidation); the HTTP layer only tested
  // 404 for GET /api/projects/:id, not for POST .../transition/*.
  // ---------------------------------------------------------------
  describe('transition on nonexistent project', () => {
    it('returns 404 NOT_FOUND when forwarding a well-formed but nonexistent UUID', async () => {
      const fakeId = '00000000-0000-0000-0000-000000000000';
      const res = await authPost(token, `/api/projects/${fakeId}/transition/forward`, {
        expectedStatus: 'anfrage',
      });

      expect(res.statusCode).toBe(404);
      expect(res.json().code).toBe('NOT_FOUND');
    });

    it('returns 404 NOT_FOUND when going backward on a nonexistent UUID', async () => {
      const fakeId = '00000000-0000-0000-0000-000000000000';
      const res = await authPost(token, `/api/projects/${fakeId}/transition/backward`, {
        expectedStatus: 'angebot',
      });

      expect(res.statusCode).toBe(404);
      expect(res.json().code).toBe('NOT_FOUND');
    });
  });
});
