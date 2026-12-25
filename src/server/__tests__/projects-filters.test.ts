/**
 * API integration tests: the project list's worker scope under the
 * Mitarbeiter filter (`assignedWorkerIds`).
 *
 * Runs against a real test database via Fastify inject (no network).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startApp, stopApp, login, authGet, authPost } from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';

describe('Project List Filters', () => {
  let token: string;

  beforeAll(async () => {
    await startApp();
    token = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
  });

  afterAll(async () => {
    await stopApp();
  });

  // Fixtures are created fresh in this block (rather than relying on
  // seed counts) so the assertions remain stable as seed data evolves.
  describe('AC-768: the Mitarbeiter filter keeps a worker inside their scope', () => {
    let worker2Id: string;
    let projectAssignedToW2: string; // assigned to worker2 only
    let projectAssignedToBoth: string; // assigned to worker1 and worker2

    beforeAll(async () => {
      // Resolve seeded user ids by username so assertions are anchored
      // to the seed contract (SEED_USERS) rather than fragile uuids.
      const usersRes = await authGet(token, '/api/users?limit=200');
      const users = usersRes.json().users as { id: string; username: string }[];
      const worker1Id = users.find((u) => u.username === SEED_USERS.worker1.username)!.id;
      worker2Id = users.find((u) => u.username === SEED_USERS.worker2.username)!.id;

      const customerRes = await authGet(token, '/api/customers');
      const customerId = (customerRes.json().customers ?? customerRes.json().data)[0].id;

      // POST takes assignedWorkerIds as the create-time assignment list.
      const make = async (number: string, workerIds: string[]) => {
        const res = await authPost(token, '/api/projects', {
          number,
          title: `assignee-filter fixture ${number}`,
          customerId,
          assignedWorkerIds: workerIds,
        });
        if (res.statusCode !== 201) {
          throw new Error(`fixture create failed for ${number}: ${res.statusCode} ${res.body}`);
        }
        return res.json().id as string;
      };
      projectAssignedToW2 = await make('FILT-AW-002', [worker2Id]);
      projectAssignedToBoth = await make('FILT-AW-003', [worker1Id, worker2Id]);
    });

    // The worker-scope predicate must AND with assignedWorkerIds — a
    // worker filtering by *other* workers' ids cannot see projects they
    // are not assigned to. Without this guarantee, a future refactor of
    // the predicate chain (e.g. moving the assignee branch outside the
    // scope AND) could regress to a data leak.
    it('worker caller cannot widen scope via assignedWorkerIds filter', async () => {
      const workerToken = await login(SEED_USERS.worker1.username, SEED_DEFAULT_PASSWORD);
      // Filter by worker2 only — the "both" fixture is assigned to
      // worker1 (the caller) as well, so scope allows it through; the
      // w2-only fixture is NOT assigned to worker1 and must NOT appear.
      const res = await authGet(
        workerToken,
        `/api/projects?assignedWorkerIds=${worker2Id}&limit=200`,
      );
      expect(res.statusCode).toBe(200);
      const ids = (res.json().data as { id: string }[]).map((p) => p.id);
      expect(ids).toContain(projectAssignedToBoth);
      expect(ids).not.toContain(projectAssignedToW2);
    });
  });
});
