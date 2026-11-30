/**
 * HTTPS posture headers — HSTS on every application response (AC-776).
 *
 * Boots `buildApp` without a DB, like `csp.test.ts`, and reads the
 * headers of any served path. The cookie half of the posture is in
 * `cookie-secure.test.ts`.
 */

import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';

let app: FastifyInstance | undefined;

afterEach(async () => {
  if (app) await app.close();
  app = undefined;
});

describe('AC-776: HSTS', () => {
  it('tells the browser to use HTTPS only, subdomains included, for 180 days', async () => {
    app = buildApp({ logger: false });
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/does-not-exist' });
    const hsts = String(res.headers['strict-transport-security']);
    expect(hsts).toMatch(/max-age=15552000\b/);
    expect(hsts).toMatch(/includeSubDomains/);
  });
});
