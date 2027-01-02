/**
 * API integration tests — `/api/events` SSE route (issue #171, ADR-0025).
 *
 * Pins:
 *
 *   - AC-789, AC-776: an authenticated GET carries `Cache-Control: no-store`
 *     and HSTS.
 *   - AC-275: a held stream ends within one heartbeat after its session
 *     ends.
 *
 * Regression guards for the route's mechanics: an authenticated GET
 * returns 200 with `Content-Type: text/event-stream` and a stream that
 * does not close on its own; a subscribed connection observes broadcasts
 * as `event: <name>` frames; an idle connection observes a `heartbeat`
 * event within the heartbeat window. The heartbeat defaults to
 * 25 s (ADR-0025); the test sets `SSE_HEARTBEAT_INTERVAL_MS` (read by
 * `routes/events.ts`) to 1 s rather than waiting >25 s of wall-clock time.
 *
 * Streaming response handling under `inject()`: Fastify's `inject()` is
 * built on `light-my-request`, which exposes `payloadAsStream: true` to
 * surface the response body as a Node `Readable` rather than a buffered
 * string. Without this, the test would deadlock waiting for the held
 * connection to close — which it never does.
 */

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Readable } from 'node:stream';

import {
  startApp,
  stopApp,
  login,
  getApp,
  getDb,
  revokeSession,
  expireSession,
  deactivateUser,
  createTestUserSession,
} from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { buildApp } from '../app.js';
import { AuthService } from '../services/AuthService.js';

/**
 * Inject a streaming response and return both the `light-my-request`
 * meta (statusCode, headers) and the underlying Node Readable. The
 * caller is responsible for `stream.destroy()` to release the held
 * response — every test that opens a stream MUST destroy it in a
 * try/finally, otherwise vitest hangs at suite teardown.
 *
 * `light-my-request`'s `payloadAsStream: true` wraps the in-process
 * response writer in a Readable. The route handler is still the real
 * Fastify route — no mocking; no real socket either.
 */
async function injectStream(
  app: FastifyInstance,
  url: string,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  cookie?: string,
): Promise<{ statusCode: number; headers: Record<string, unknown>; stream: Readable }> {
  const res = await app.inject({
    method,
    url,
    headers: cookie ? { cookie } : undefined,
    payloadAsStream: true,
  });
  return {
    statusCode: res.statusCode,
    headers: res.headers as Record<string, unknown>,
    stream: res.stream(),
  };
}

/**
 * Read up to `maxBytes` from a stream, or until a deadline elapses.
 * Resolves with whatever has accumulated by then. Used to sample a
 * non-terminating SSE response without waiting for it to close.
 */
function readWithDeadline(stream: Readable, ms: number, maxBytes = 4096): Promise<string> {
  return new Promise((resolve) => {
    let acc = '';
    const finish = (): void => {
      stream.removeListener('data', onData);
      resolve(acc);
    };
    const onData = (chunk: Buffer | string): void => {
      acc += typeof chunk === 'string' ? chunk : chunk.toString('utf-8');
      if (acc.length >= maxBytes) finish();
    };
    stream.on('data', onData);
    setTimeout(finish, ms);
  });
}

/**
 * Drain & destroy a held SSE stream. inject()'s in-process writer keeps
 * the Fastify reply open until the consumer signals "done"; without
 * destroy() the suite hangs at afterAll.
 */
function closeStream(stream: Readable): void {
  stream.destroy();
}

/**
 * Module-level bus accessors — the route subscribes against the
 * singleton bus, so tests assert subscriber count there. Loaded
 * dynamically through the same path the broadcast arm uses.
 */
async function loadBus(): Promise<{ size: () => number }> {
  const path = '../sse/bus.js';
  const mod = (await import(/* @vite-ignore */ path)) as { size: () => number };
  return mod;
}

/**
 * Wait until a predicate becomes true, polled at 25 ms. Resolves on
 * the first truthy poll, or after `ms` if the predicate never holds.
 * Used by AC-275 to wait for the heartbeat-driven teardown.
 */
async function waitFor(predicate: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise<void>((r) => setTimeout(r, 25));
  }
  return predicate();
}

/**
 * Expected bus-module surface for the broadcast arm. The route registers
 * subscribers on the same module the AttachmentService emits into; tests
 * call `broadcast` directly to assert the route's wiring without
 * depending on a real mutation that may or may not yet emit (the
 * emission wiring itself is pinned in
 * `attachments-storage-usage-events.test.ts`).
 *
 * The exact module path is the implementer's choice — `../sse/bus.js`
 * matches the `attachments-sse-bus.test.ts` guess.
 */
async function loadBroadcast(): Promise<(eventName: string) => void> {
  // Dynamic import via a string variable so TS --noEmit does not block
  // the file. The bus module does not exist at step-3 time; the import
  // fails at runtime with MODULE_NOT_FOUND.
  const path = '../sse/bus.js';
  const mod = (await import(/* @vite-ignore */ path)) as {
    broadcast: (eventName: string) => void;
  };
  return mod.broadcast;
}

/** Whether the server has ended the response. `end` fires only on a stream that is being read. */
function trackEnd(stream: Readable): () => boolean {
  let ended = false;
  stream.once('end', () => {
    ended = true;
  });
  stream.resume();
  return () => ended;
}

describe('GET /api/events — SSE route', () => {
  let app: FastifyInstance;
  let ownerToken: string;

  beforeAll(async () => {
    // SSE_HEARTBEAT_INTERVAL_MS makes the heartbeat assertion run in
    // seconds rather than >25 s of wall-clock. Set it BEFORE buildApp()
    // reads env. The 1000 ms
    // floor matches the schema's documented lower bound (1 s minimum;
    // see env.ts and architecture.md §12.2).
    process.env.SSE_HEARTBEAT_INTERVAL_MS = '1000';
    await startApp();
    app = getApp();
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
  });

  afterAll(async () => {
    await stopApp();
    delete process.env.SSE_HEARTBEAT_INTERVAL_MS;
  });

  // -------------------------------------------------------------------
  // Content-type + cache directive on the authenticated branch.
  // -------------------------------------------------------------------
  describe('response-stream shape on the authenticated branch', () => {
    it('returns 200 with Content-Type: text/event-stream, Cache-Control: no-store (AC-789) and HSTS (AC-776)', async () => {
      const { statusCode, headers, stream } = await injectStream(
        app,
        '/api/events',
        'GET',
        `session=${ownerToken}`,
      );
      try {
        expect(statusCode).toBe(200);
        expect(String(headers['content-type'] ?? '')).toContain('text/event-stream');
        // The route writes its own headers (`reply.hijack()`), so the
        // global no-store default does not reach it.
        expect(headers['cache-control']).toBe('no-store');
        expect(headers['strict-transport-security']).toMatch(/max-age=[1-9]/);
      } finally {
        closeStream(stream);
      }
    });

    it('the response stream stays open (does not terminate on its own)', async () => {
      // The response stream does not close on its own.
      // We sample for 200 ms and assert the stream has not ended — a
      // route that returned a single string and closed (the Fastify
      // default for a sync handler) would fire `end` immediately.
      const { stream } = await injectStream(app, '/api/events', 'GET', `session=${ownerToken}`);
      try {
        const ended = trackEnd(stream);
        await new Promise<void>((r) => setTimeout(r, 200));
        expect(ended()).toBe(false);
      } finally {
        closeStream(stream);
      }
    });
  });

  // -------------------------------------------------------------------
  // Broadcast reaches a subscribed connection.
  // -------------------------------------------------------------------
  describe('broadcast delivery', () => {
    it('a synthetic broadcast lands as an `event: storage_usage_changed` frame on the held stream', async () => {
      const broadcast = await loadBroadcast();
      const { stream } = await injectStream(app, '/api/events', 'GET', `session=${ownerToken}`);
      try {
        // Start reading BEFORE broadcasting. A handler that writes the
        // headers async (fastify: defer to next tick) needs the request
        // to be fully accepted before broadcast() will reach this
        // subscriber. 50 ms is generous but cheap.
        const readPromise = readWithDeadline(stream, 250);
        await new Promise<void>((r) => setTimeout(r, 50));
        broadcast('storage_usage_changed');
        const body = await readPromise;

        // Pins the `event:` line only; the `data:` shape is pinned in
        // `sse-emitters-payload.test.ts`. A regression that omits the
        // `event:` line would land as an unnamed frame and break the EventSource
        // dispatch on the consumer.
        expect(body).toMatch(/event: storage_usage_changed/);
        // SSE record terminator — a frame must end with a blank line
        // for the browser to dispatch it. We assert presence of
        // `\n\n` somewhere after the event line.
        expect(body).toMatch(/event: storage_usage_changed[\s\S]*\n\n/);
      } finally {
        closeStream(stream);
      }
    });
  });

  // -------------------------------------------------------------------
  // Heartbeat.
  // -------------------------------------------------------------------
  describe('heartbeat', () => {
    const HEARTBEAT_FRAMES = /^event: heartbeat\ndata: .+\n\n/gm;

    it('#1665: an idle connection keeps getting an event the page can see, one per configured heartbeat interval', async () => {
      // 25 s default (ADR-0025). The schema bounds the
      // configurable interval at 1 s minimum (env.ts), so the test
      // cadence is 1 s and the read deadline budget is 1.5 s: the
      // heartbeat sent at once, and one after the interval.
      const { stream } = await injectStream(app, '/api/events', 'GET', `session=${ownerToken}`);
      try {
        const body = await readWithDeadline(stream, 1500);
        // `EventSource` keeps comment lines and frames without data to itself.
        expect(body.match(HEARTBEAT_FRAMES)?.length).toBeGreaterThanOrEqual(2);
      } finally {
        closeStream(stream);
      }
    });

    it('#1665: the heartbeat goes on while the session check fails, as the page would give up the connection', async () => {
      const spy = vi
        .spyOn(AuthService.prototype, 'isSessionValid')
        .mockRejectedValue(new Error('connection terminated'));
      const { stream } = await injectStream(app, '/api/events', 'GET', `session=${ownerToken}`);
      try {
        const body = await readWithDeadline(stream, 1500);
        expect(spy).toHaveBeenCalled();
        expect(body.match(HEARTBEAT_FRAMES)?.length).toBeGreaterThanOrEqual(2);
      } finally {
        spy.mockRestore();
        closeStream(stream);
      }
    });

    it('#1665: the first heartbeat comes at once, as a proxy may hold the headers back until the first bytes', async () => {
      const { stream } = await injectStream(app, '/api/events', 'GET', `session=${ownerToken}`);
      try {
        expect(await readWithDeadline(stream, 300)).toMatch(/^event: heartbeat\n/);
      } finally {
        closeStream(stream);
      }
    });
  });

  // -------------------------------------------------------------------
  // AC-275 — session re-validation on held streams (CWE-613, issue #173).
  //
  // The auth preHandler runs once at connect time. Without re-validation
  // a session that gets deleted (logout / reaper / `deleteSessionsByUserId`),
  // expires naturally, or whose user is deactivated mid-stream would
  // keep receiving frames until the client disconnects. The route
  // re-runs `findSession()` at every heartbeat tick and ends the
  // response when the session is no longer valid; the test cadence is
  // 1 s (as in the heartbeat arm), so the bound is "stream ends within ~1.5 s
  // of the invalidating mutation".
  //
  // Three arms cover the three independent invalidation modes — the
  // single re-check covers all three, but the test asserts each path
  // surfaces correctly so a future fix that only handles one mode (e.g.
  // hooking the logout call site but not the user-deactivation cascade)
  // would surface here.
  //
  // Each arm logs in / mints a fresh session so the arms cannot
  // interfere with each other or with the arms above.
  // -------------------------------------------------------------------
  describe('AC-275: session re-validation on held streams', () => {
    it('ends the stream and removes the subscriber within one heartbeat after the session row is deleted', async () => {
      // Models logout, the periodic session reaper, and
      // `UserService.deactivateUser`'s `deleteSessionsByUserId` cascade.
      const bus = await loadBus();
      const baseline = bus.size();
      const token = await login(SEED_USERS.worker1.username, SEED_DEFAULT_PASSWORD);
      const { stream } = await injectStream(app, '/api/events', 'GET', `session=${token}`);
      const ended = trackEnd(stream);
      try {
        // Let the connection register before mutating; otherwise the
        // deletion races with `subscribe()` and the test asserts the
        // wrong window. A 100 ms wait is generous given the 1 s
        // heartbeat cadence.
        await new Promise<void>((r) => setTimeout(r, 100));
        expect(bus.size()).toBe(baseline + 1);
        await revokeSession(token);
        // Heartbeat cadence is 1 s; budget the wait at 2.5 s for one
        // tick + the async findSession round-trip + scheduling slack.
        expect(await waitFor(ended, 2500)).toBe(true);
        expect(bus.size()).toBe(baseline);
      } finally {
        closeStream(stream);
      }
    });

    it('ends the stream and removes the subscriber within one heartbeat after the session row expires', async () => {
      // Models natural expiry (`session.expiresAt < now`). The reaper
      // would eventually delete the row, but the auth gate triggers the
      // moment `isSessionExpired()` returns true, which is what the
      // re-validation checks.
      const bus = await loadBus();
      const baseline = bus.size();
      const token = await login(SEED_USERS.worker2.username, SEED_DEFAULT_PASSWORD);
      const { stream } = await injectStream(app, '/api/events', 'GET', `session=${token}`);
      const ended = trackEnd(stream);
      try {
        await new Promise<void>((r) => setTimeout(r, 100));
        expect(bus.size()).toBe(baseline + 1);
        await expireSession(token);
        expect(await waitFor(ended, 2500)).toBe(true);
        expect(bus.size()).toBe(baseline);
      } finally {
        closeStream(stream);
      }
    });

    it('ends the stream and removes the subscriber within one heartbeat after the user is deactivated', async () => {
      // Models the admin-lockout path: `users.active = false` while
      // sessions still exist. The repo-level deactivate flips the flag
      // without touching the session table — the only signal the held
      // stream gets is the joined `user.active` column on `findSession()`.
      // A mint-on-the-fly user keeps this arm independent of seed-user
      // state across files.
      const bus = await loadBus();
      const baseline = bus.size();
      const { userId, token } = await createTestUserSession({ roles: ['worker'] });
      const { stream } = await injectStream(app, '/api/events', 'GET', `session=${token}`);
      const ended = trackEnd(stream);
      try {
        await new Promise<void>((r) => setTimeout(r, 100));
        expect(bus.size()).toBe(baseline + 1);
        await deactivateUser(userId);
        expect(await waitFor(ended, 2500)).toBe(true);
        expect(bus.size()).toBe(baseline);
      } finally {
        closeStream(stream);
      }
    });

    it('a check that fails once neither ends the stream nor stops the later checks', async () => {
      const token = await login(SEED_USERS.worker1.username, SEED_DEFAULT_PASSWORD);
      const { stream } = await injectStream(app, '/api/events', 'GET', `session=${token}`);
      const ended = trackEnd(stream);
      // Only this stream's first check fails.
      const isSessionValid = AuthService.prototype.isSessionValid;
      let checks = 0;
      const spy = vi.spyOn(AuthService.prototype, 'isSessionValid').mockImplementation(function (
        this: AuthService,
        checked: string,
      ) {
        if (checked === token && ++checks === 1) {
          return Promise.reject(new Error('connection terminated'));
        }
        return isSessionValid.call(this, checked);
      });
      try {
        expect(await waitFor(() => checks === 1, 2500)).toBe(true);
        await new Promise<void>((r) => setTimeout(r, 100));
        expect(ended()).toBe(false);

        await revokeSession(token);
        expect(await waitFor(ended, 2500)).toBe(true);
      } finally {
        spy.mockRestore();
        closeStream(stream);
      }
    });
  });

  describe('shutdown', () => {
    it('#1680: closing the app ends a held stream instead of waiting for the client to leave', async () => {
      // Its own app on a real socket: `inject()` has no connection that
      // `close()` could wait for.
      const listening = buildApp({ db: getDb(), rateLimit: false });
      const origin = await listening.listen({ port: 0, host: '127.0.0.1' });
      const client = new AbortController();
      const response = await fetch(`${origin}/api/events`, {
        headers: { cookie: `session=${ownerToken}` },
        signal: client.signal,
      });
      let closed = false;
      const closing = listening.close().then(() => {
        closed = true;
      });
      try {
        expect(response.status).toBe(200);
        // Less than a heartbeat: the next one can be 25 s away in production.
        expect(await waitFor(() => closed, 500)).toBe(true);
      } finally {
        client.abort();
        await closing;
      }
    });
  });
});
