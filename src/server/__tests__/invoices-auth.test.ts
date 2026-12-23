/**
 * Who may call the invoice endpoints (AC-574, AC-576; api.md §14.3).
 *
 * A worker holds no invoice permission, a bookkeeper only
 * `invoice:read`. The ids are unknown on purpose: a permission gate that
 * is gone answers 404, not 403.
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
} from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';

const ID = crypto.randomUUID();
const stale = { expectedVersion: 1 };

const READS = {
  list: (t: string) => authGet(t, '/api/invoices'),
  'list years': (t: string) => authGet(t, '/api/invoices/years'),
  get: (t: string) => authGet(t, `/api/invoices/${ID}`),
  download: (t: string) => authGet(t, `/api/invoices/${ID}/pdf`),
  export: (t: string) => authPost(t, '/api/invoices/export', { filter: {} }),
};

const WRITES = {
  create: (t: string) => authPost(t, '/api/invoices', { projectId: ID, lines: [] }),
  save: (t: string) => authPatch(t, `/api/invoices/${ID}`, { ...stale, lines: [] }),
  discard: (t: string) => authDelete(t, `/api/invoices/${ID}?expectedVersion=1`),
  issue: (t: string) => authPost(t, `/api/invoices/${ID}/issue`, stale),
  cancel: (t: string) => authPost(t, `/api/invoices/${ID}/cancel`, {}),
};

describe('invoice endpoints: permissions', () => {
  let officeToken: string;
  let workerToken: string;
  let bookkeeperToken: string;

  beforeAll(async () => {
    await startApp();
    [officeToken, workerToken, bookkeeperToken] = await Promise.all([
      login(SEED_USERS.office.username, SEED_DEFAULT_PASSWORD),
      login(SEED_USERS.worker1.username, SEED_DEFAULT_PASSWORD),
      login(SEED_USERS.bookkeeper.username, SEED_DEFAULT_PASSWORD),
    ]);
  });

  afterAll(async () => {
    await stopApp();
  });

  it('AC-574: a request without a session is refused', async () => {
    const res = await READS.list('');
    expect(res.statusCode).toBe(401);
  });

  it.each(Object.entries(READS))('AC-576: a worker may not %s', async (_name, call) => {
    const res = await call(workerToken);
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('NOT_PERMITTED');
  });

  it.each(Object.entries(WRITES))('AC-576: a bookkeeper may not %s', async (_name, call) => {
    const res = await call(bookkeeperToken);
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('NOT_PERMITTED');
  });

  // An unknown id answers 404 to a caller past the permission gate.
  it.each(Object.entries(READS))('AC-576: a bookkeeper may %s', async (_name, call) => {
    expect([200, 404]).toContain((await call(bookkeeperToken)).statusCode);
  });

  it.each(Object.entries(WRITES))('AC-576: the office may %s', async (_name, call) => {
    expect((await call(officeToken)).statusCode).toBe(404);
  });
});
