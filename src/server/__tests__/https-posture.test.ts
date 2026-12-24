/**
 * HTTPS posture headers — HSTS on every application response (AC-776).
 *
 * Boots `buildApp` without a DB, like `csp.test.ts`. The event stream
 * writes its headers itself: `attachments-events-route.test.ts`. The
 * cookie half of the posture is in `cookie-secure.test.ts`.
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
  it.each([
    ['a success', '/ok', 200],
    ['a server error', '/boom', 500],
    ['an unknown URL', '/does-not-exist', 404],
  ])(
    'tells the browser on %s to use HTTPS only, subdomains included, for 180 days',
    async (_what, url, status) => {
      app = buildApp({ logger: false });
      app.get('/ok', async () => ({ ok: true }));
      app.get('/boom', async () => {
        throw new Error('boom');
      });
      await app.ready();
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(status);
      const hsts = String(res.headers['strict-transport-security']);
      expect(hsts).toMatch(/max-age=15552000\b/);
      expect(hsts).toMatch(/includeSubDomains/);
    },
  );
});
