/**
 * Global error handler — 4xx pass-through and log levels (AC-769).
 *
 * Verifies that the API server's `setErrorHandler` and `setNotFoundHandler`
 * honor the HTTP statusCode native to a 4xx-class failure rather than
 * collapsing it to 500 SERVER_ERROR. Existing branches (schema-validation
 * 422, 5xx fallback) are exercised here as regression guards. The
 * 429 answer itself is covered end-to-end in `rate-limit.test.ts`; only
 * its log level is pinned here.
 *
 * The test builds a routeless app via `buildApp({ db: undefined })` so the
 * global error / not-found handlers are installed without the production
 * routes running, then attaches per-test routes that drive each handler
 * branch. Logger calls are captured to verify the operational `error`
 * level reflects only genuine 5xx failures.
 *
 * Pins AC-769; the status mapping is a regression guard for the internal
 * HTTP API.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from '../app.js';
import {
  installErrorHandler,
  installNotFoundHandler,
  installSpaAwareNotFoundHandler,
} from '../error-handler.js';
import { AppError, notFound, serverError } from '../errors.js';
import { registerStaticAssets } from '../staticCache.js';

const TINY_BODY_LIMIT = 100;

const SCHEMA_X_INTEGER = {
  body: {
    type: 'object',
    required: ['x'],
    properties: { x: { type: 'integer' } },
    additionalProperties: false,
  },
} as const;

let app: FastifyInstance;
let errorSpy: ReturnType<typeof vi.spyOn>;

describe('AC-769: global error handler 4xx pass-through', () => {
  beforeAll(async () => {
    app = buildApp({ logger: false, rateLimit: false });
    // buildApp leaves the not-found handler to the composer (start.ts
    // mounts an SPA-aware variant); install the API-only one here so
    // the ROUTE_NOT_FOUND branch is exercised.
    installNotFoundHandler(app);
    errorSpy = vi.spyOn(app.log, 'error');

    // /test/echo — no body schema, so empty-JSON-body and unsupported
    // media-type cases are decided by the content-type parser, not ajv.
    app.post('/test/echo', async (req, reply) => reply.send({ received: req.body }));

    // /test/tiny — per-route bodyLimit so the oversize case is cheap to trigger.
    app.post('/test/tiny', { bodyLimit: TINY_BODY_LIMIT }, async (req, reply) =>
      reply.send({ received: req.body }),
    );

    // /test/schema — body schema for the regression-guard 422 branch.
    app.post('/test/schema', { schema: SCHEMA_X_INTEGER }, async (_req, reply) =>
      reply.send({ ok: true }),
    );

    // /test/throw-503 — synthetic 5xx error from inside a handler.
    app.post('/test/throw-503', async () => {
      const err = new Error('synthetic upstream') as Error & { statusCode: number };
      err.statusCode = 503;
      throw err;
    });

    // /test/throw-no-status — synthetic error with no statusCode at all.
    // Assumes Fastify leaves `statusCode` undefined on a plain `throw new Error()`
    // when delegating to `setErrorHandler`. If a future Fastify auto-attaches
    // a 500 here, this case collapses into the throw-503 case — adjust by
    // asserting on `statusCode === undefined` inside the handler under test.
    app.post('/test/throw-no-status', async () => {
      throw new Error('synthetic without statusCode');
    });

    // /test/throw-sqlstate/:code — a node-postgres error as drizzle-orm
    // surfaces it: the SQLSTATE sits on the wrapped `cause`.
    app.post('/test/throw-sqlstate/:code', async (req) => {
      const { code } = req.params as { code: string };
      const pgError = Object.assign(new Error('synthetic pg error'), { code });
      throw new Error('Failed query', { cause: pgError });
    });

    await app.ready();
  });

  afterAll(async () => {
    errorSpy?.mockRestore();
    if (app) await app.close();
  });

  // ---------------- Transport-layer 4xx: the new contract ----------------

  it('empty JSON body → 400 VALIDATION_ERROR (not 500)', async () => {
    errorSpy.mockClear();
    const res = await app.inject({
      method: 'POST',
      url: '/test/echo',
      headers: { 'content-type': 'application/json' },
      payload: '',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('VALIDATION_ERROR');
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('payload exceeding the configured limit → 413 VALIDATION_ERROR (not 500)', async () => {
    errorSpy.mockClear();
    const oversized = JSON.stringify({ x: 'a'.repeat(TINY_BODY_LIMIT * 2) });
    const res = await app.inject({
      method: 'POST',
      url: '/test/tiny',
      headers: { 'content-type': 'application/json' },
      payload: oversized,
    });
    expect(res.statusCode).toBe(413);
    expect(res.json().code).toBe('VALIDATION_ERROR');
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('unsupported Content-Type → 415 VALIDATION_ERROR (not 500)', async () => {
    errorSpy.mockClear();
    const res = await app.inject({
      method: 'POST',
      url: '/test/echo',
      headers: { 'content-type': 'application/xml' },
      payload: '<x>1</x>',
    });
    expect(res.statusCode).toBe(415);
    expect(res.json().code).toBe('VALIDATION_ERROR');
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('unknown URL → 404 ROUTE_NOT_FOUND (not the default Fastify shape)', async () => {
    errorSpy.mockClear();
    const res = await app.inject({
      method: 'GET',
      url: '/api/this-route-does-not-exist',
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('ROUTE_NOT_FOUND');
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('unknown URL with a JSON body → 404 ROUTE_NOT_FOUND, not a body refusal (AC-516)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/this-route-does-not-exist',
      payload: { a: 1 },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('ROUTE_NOT_FOUND');
  });

  it('known URL under a verb it does not serve → 404 ROUTE_NOT_FOUND (api.md §14.4.1)', async () => {
    // An unserved verb is routed exactly like an unknown URL, so every
    // endpoint answers it the same way.
    const res = await app.inject({ method: 'GET', url: '/test/echo' });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('ROUTE_NOT_FOUND');
  });

  // ---------------- Existing branches: regression guards ----------------

  it('schema-validation rejection still → 422 VALIDATION_ERROR with details', async () => {
    errorSpy.mockClear();
    const res = await app.inject({
      method: 'POST',
      url: '/test/schema',
      payload: { x: 'not-an-integer' },
    });
    expect(res.statusCode).toBe(422);
    const body = res.json();
    expect(body.code).toBe('VALIDATION_ERROR');
    expect(Array.isArray(body.details)).toBe(true);
    expect(body.details.length).toBeGreaterThan(0);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  // ---------------- 5xx fallback: regression guards ----------------

  it('synthetic 5xx error (statusCode 503) → 500 SERVER_ERROR (logged at error)', async () => {
    errorSpy.mockClear();
    const res = await app.inject({
      method: 'POST',
      url: '/test/throw-503',
    });
    expect(res.statusCode).toBe(500);
    expect(res.json().code).toBe('SERVER_ERROR');
    expect(errorSpy).toHaveBeenCalled();
  });

  it('error without statusCode → 500 SERVER_ERROR (logged at error)', async () => {
    errorSpy.mockClear();
    const res = await app.inject({
      method: 'POST',
      url: '/test/throw-no-status',
    });
    expect(res.statusCode).toBe(500);
    expect(res.json().code).toBe('SERVER_ERROR');
    expect(errorSpy).toHaveBeenCalled();
  });

  // api.md §14.4.1: a value the column cannot hold breaks a field
  // constraint — a validation error, whichever route schema missed it.
  it.each([
    { code: '22001', what: 'value too long' },
    { code: '22003', what: 'numeric value out of range' },
  ])('SQLSTATE $code ($what) → 422 VALIDATION_ERROR (not 500)', async ({ code }) => {
    errorSpy.mockClear();
    const res = await app.inject({ method: 'POST', url: `/test/throw-sqlstate/${code}` });
    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe('VALIDATION_ERROR');
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('any other SQLSTATE still → 500 SERVER_ERROR', async () => {
    errorSpy.mockClear();
    const res = await app.inject({ method: 'POST', url: '/test/throw-sqlstate/22P02' });
    expect(res.statusCode).toBe(500);
    expect(res.json().code).toBe('SERVER_ERROR');
    expect(errorSpy).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------
// AC-769, `AppError` branch. Its own app because the assertion is on
// `request.log` — a pino child of `app.log`, whose bound methods a
// `vi.spyOn(app.log, 'error')` never sees. Capturing the stream reads
// what actually reaches a log sink, which is the property under test.
//
// The branch returns before the 5xx fallback, so it carries its own
// logging decision — the gap a 500 with its own code fell through.
// ---------------------------------------------------------------------
describe('AC-769: an AppError carrying a 5xx logs at the operational error level', () => {
  async function inject(url: string, handler: () => Promise<never>) {
    const lines: string[] = [];
    const probe = Fastify({
      logger: { level: 'trace', stream: { write: (s: string) => void lines.push(s) } },
    });
    installErrorHandler(probe);
    probe.get(url, handler);
    await probe.ready();
    const res = await probe.inject({ method: 'GET', url });
    await probe.close();
    return { res, errorLines: lines.filter((l) => JSON.parse(l).level === 50) };
  }

  it('500 AppError → answered AND logged, not answered silently', async () => {
    const { res, errorLines } = await inject('/boom', async () => {
      throw serverError();
    });

    expect(res.statusCode).toBe(500);
    expect(res.json().code).toBe('SERVER_ERROR');
    // The property under test. The wire response is unchanged by the fix
    // — `SERVER_ERROR` either way — so the log entry is the whole
    // difference between an operator seeing this failure and not.
    expect(errorLines).toHaveLength(1);
    expect(JSON.parse(errorLines[0]!).code).toBe('SERVER_ERROR');
  });

  it('any other 5xx AppError is logged too', async () => {
    const { res, errorLines } = await inject('/down', async () => {
      throw new AppError('SERVER_ERROR', 'storage down', 503);
    });
    expect(res.statusCode).toBe(503);
    expect(errorLines).toHaveLength(1);
  });

  it('a rate-limit refusal stays below error level', async () => {
    const { res, errorLines } = await inject('/slow-down', async () => {
      throw Object.assign(new Error('limit'), { statusCode: 429 });
    });
    expect(res.statusCode).toBe(429);
    expect(errorLines).toEqual([]);
  });

  it('4xx AppError stays below error level — 5xx alerting keeps its meaning', async () => {
    // The other half of AC-769. Logging every `AppError`
    // would fix the silence by drowning it: a 404 for a stale id is not
    // an incident.
    const { res, errorLines } = await inject('/nope', async () => {
      throw notFound();
    });

    expect(res.statusCode).toBe(404);
    expect(errorLines).toEqual([]);
  });
});

// ---------------------------------------------------------------------
// AC-783: a failed request's response carries no internals. Each error
// below holds a stack, a server path and database identifiers; none may
// reach the client, whatever status the handler maps it to.
// ---------------------------------------------------------------------
describe('AC-783: error responses carry no stack trace, database identifier or file path', () => {
  const INTERNALS = [
    '/srv/app/src/server/repositories/users.ts',
    'users_username_key',
    'password_hash',
    'relation "users"',
  ];

  function pgFailure(code: string) {
    const pgError = Object.assign(
      new Error(`value too long for column "password_hash" of relation "users"`),
      {
        code,
        table: 'users',
        column: 'password_hash',
        constraint: 'users_username_key',
        detail: 'Key (username)=(x) already exists.',
      },
    );
    return new Error('Failed query: select * from users', { cause: pgError });
  }

  async function respond(make: () => Error) {
    const probe = Fastify({ logger: false });
    installErrorHandler(probe);
    probe.get('/fail', async () => {
      const err = make();
      err.stack = `Error: boom\n    at find (${INTERNALS[0]}:12:7)`;
      throw err;
    });
    await probe.ready();
    const res = await probe.inject({ method: 'GET', url: '/fail' });
    await probe.close();
    return res;
  }

  it.each([
    {
      what: 'an unexpected error',
      make: () => new Error(`boom in ${INTERNALS[0]} on relation "users"`),
    },
    { what: 'a database error the handler maps to 500', make: () => pgFailure('23505') },
    {
      what: 'a database error the handler maps to a validation error',
      make: () => pgFailure('22001'),
    },
  ])('$what', async ({ make }) => {
    const res = await respond(make);
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(res.json()).not.toHaveProperty('stack');
    for (const internal of [...INTERNALS, 'at find', 'Failed query', 'Key (username)']) {
      expect(res.body).not.toContain(internal);
    }
  });
});

// Production composition (start.ts): buildApp + @fastify/static +
// installSpaAwareNotFoundHandler. Mirrors the wiring in start.ts
// closely enough that a regression in any of the three layers — a
// duplicate setNotFoundHandler in buildApp (the bug that crashed the
// merge of #160), a wrong /api branch, or a broken SPA fallback —
// fails this test in <2s instead of the 8-minute push-to-main smoke.
describe('production composition — SPA-aware not-found handler', () => {
  let app: FastifyInstance;
  let distDir: string;

  beforeAll(async () => {
    distDir = mkdtempSync(join(tmpdir(), 'spa-fallback-test-'));
    writeFileSync(join(distDir, 'index.html'), '<!doctype html><body>SPA</body>');

    app = buildApp({ logger: false, rateLimit: false });
    // Production helper, not a hand-rolled option set — otherwise this
    // proves the fallback under options start.ts does not use.
    await registerStaticAssets(app, distDir);
    installSpaAwareNotFoundHandler(app);
    await app.ready();
  });

  afterAll(async () => {
    if (app) await app.close();
    if (distDir) rmSync(distDir, { recursive: true, force: true });
  });

  it('/api/<unknown> → 404 ROUTE_NOT_FOUND (structured AppError shape)', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/this-route-does-not-exist' });
    expect(res.statusCode).toBe(404);
    const body = res.json();
    expect(body.code).toBe('ROUTE_NOT_FOUND');
    expect(typeof body.message).toBe('string');
  });

  it('non-/api unrouted path → 200 with the SPA index.html', async () => {
    const res = await app.inject({ method: 'GET', url: '/projects/some-deep-link' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('SPA');
    expect(res.headers['content-type']).toMatch(/text\/html/);
  });

  // Without SW control the synthetic-origin request reaches the
  // server; the app shell would pass `response.ok` and be saved as the
  // attachment (#519).
  it('/encrypted-storage/<…> → 404 ROUTE_NOT_FOUND, never the SPA index.html', async () => {
    const res = await app.inject({ method: 'GET', url: '/encrypted-storage/p-1/a-1.original' });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('ROUTE_NOT_FOUND');
  });

  // A browser that hands downloads to Android's download manager asks the
  // server for the ZIP the Service Worker holds (AC-806); the app shell would
  // be saved under the ZIP's name (#1557).
  it('/stream-download/<id> → 404 ROUTE_NOT_FOUND, never the SPA index.html', async () => {
    const res = await app.inject({ method: 'GET', url: '/stream-download/z-1' });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('ROUTE_NOT_FOUND');
  });
});

// Call-site pin (technique per env.test.ts / baseline-guard.test.ts) for the
// dev/prod branch in start.ts. The composition test above proves the
// production wiring behaves correctly once assembled; it does not prove
// start.ts only assembles it in production. That decision is inline in
// `start()` (not a separable pure function — extracting one would be a
// larger refactor than the fix warrants), so an inject()-based test can't
// exercise it directly without duplicating the composition test above with
// nothing to serve. Source-string pinning is the minimum-invasive way to
// make a regression back to gating on `existsSync(DIST_ROOT)` alone loud.
describe('start.ts call-site pin — dist/ serving gated on isProduction, not existsSync', () => {
  const startTsPath = resolve(dirname(fileURLToPath(import.meta.url)), '../start.ts');
  const startSource = readFileSync(startTsPath, 'utf8');
  const stripped = startSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

  // Anchor on `existsSync(DIST_ROOT)` — its only call site in start.ts,
  // the constant itself now living in `staticRoot.ts` — so this can't
  // accidentally match the unrelated `if (isProduction)` used earlier in
  // start.ts for cookie config.
  const distGateIdx = stripped.indexOf('existsSync(DIST_ROOT)');
  const ifProdIdx = stripped.lastIndexOf('if (isProduction)', distGateIdx);
  const registerIdx = stripped.indexOf('registerStaticAssets(app', distGateIdx);

  it('gates both the missing-dist throw and the static registration on isProduction', () => {
    expect(distGateIdx).toBeGreaterThan(-1);
    expect(ifProdIdx).toBeGreaterThan(-1);
    expect(registerIdx).toBeGreaterThan(-1);
    expect(ifProdIdx).toBeLessThan(distGateIdx);

    const throwIdx = stripped.indexOf('throw new Error', distGateIdx);
    expect(throwIdx).toBeGreaterThan(distGateIdx);
    expect(throwIdx).toBeLessThan(registerIdx);
    expect(distGateIdx).toBeLessThan(registerIdx);
  });

  it('the non-production branch installs the plain not-found handler, not the SPA-aware one', () => {
    const spaHandlerIdx = stripped.indexOf('installSpaAwareNotFoundHandler(app)', registerIdx);
    const elseIdx = stripped.indexOf('} else {', spaHandlerIdx);
    const notFoundIdx = stripped.indexOf('installNotFoundHandler(app)', elseIdx);
    expect(spaHandlerIdx).toBeGreaterThan(registerIdx);
    expect(elseIdx).toBeGreaterThan(spaHandlerIdx);
    expect(notFoundIdx).toBeGreaterThan(elseIdx);
  });
});
