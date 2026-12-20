/**
 * API integration tests: Get single project.
 *
 * Runs against a real test database via Fastify inject (no network).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startApp, stopApp, login, authGet, authPost, authDelete } from '../../test/api-helpers.js';

describe('Project Operations — Get Single', () => {
  let token: string;

  beforeAll(async () => {
    await startApp();
    token = await login('inhaber', 'changeme');
  });

  afterAll(async () => {
    await stopApp();
  });

  // Clicking an archived project (e.g. from the audit feed) surfaced the
  // "nicht gefunden" message, collapsing the actionable archive state into
  // a "never existed" lie. The endpoint returns 200 with the project
  // payload and `deleted: true` so the UI can render a read-only preview.
  // AC-499 (mutations rejected on archived rows) is enforced by mutation
  // routes via `getProjectForMutation`, not by this read path.
  it('#128: returns 200 with deleted:true for a soft-deleted (archived) project, not 404', async () => {
    // Grab any existing customer id — mirrors the shape handling in
    // projects-crud.test.ts (customers may land under `customers` or
    // `data` depending on the envelope path).
    const customersRes = await authGet(token, '/api/customers');
    const customersBody = customersRes.json();
    const customers = customersBody.customers ?? customersBody.data;
    const customerId = customers[0].id;

    const createRes = await authPost(token, '/api/projects', {
      number: 'GET-ARCH-1',
      title: 'To Be Archived',
      customerId,
    });
    expect(createRes.statusCode).toBe(201);
    const archivedId = createRes.json().id;

    const delRes = await authDelete(token, `/api/projects/${archivedId}`);
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json().deleted).toBe(true);

    const res = await authGet(token, `/api/projects/${archivedId}`);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.id).toBe(archivedId);
    expect(body.deleted).toBe(true);
    // The full payload is preserved so the read-only preview can render
    // every field — anything weaker would re-introduce the data-loss the
    // 410 surface had.
    expect(body.title).toBe('To Be Archived');
    expect(body.number).toBe('GET-ARCH-1');
    expect(body.customer).toBeTruthy();
  });
});
