/**
 * Realtime invalidation channel — `GET /api/events` (ADR-0025,
 * AC-275, AC-680).
 *
 * Single multiplexed Server-Sent Events response. The handler accepts
 * an authenticated session, opens an indefinite `text/event-stream`,
 * subscribes the connection to the in-process bus
 * (`src/server/sse/bus.ts`), arms a heartbeat timer, and tears down on
 * connection close. Authorization is at the consumer endpoints the
 * client refetches, not at the event — so the route applies the same
 * `authenticate` preHandler as every other gated `/api/*` plugin and
 * does not narrow further by role.
 *
 * The 25-second heartbeat is configurable via `SSE_HEARTBEAT_INTERVAL_MS`
 * — see `src/server/config/env.ts`. Each connection runs its own
 * `setInterval` (independent per connection, not coordinated across
 * the subscriber set).
 *
 * Session re-validation (AC-275, CWE-613). The `authenticate` preHandler
 * runs once at connect time. Without re-validation a session that
 * naturally expires, gets revoked by logout, gets reaped, or whose user
 * is deactivated mid-stream would keep receiving frames until the client
 * disconnects on its own. Each heartbeat tick re-runs
 * `AuthService.isSessionValid(token)` against the cookie token; a
 * missing, expired, or inactive-user session ends the response.
 * Detection bound: one heartbeat interval post-revocation. DB cost: one
 * query per connection per heartbeat — independent of broadcast rate.
 */

import type { FastifyInstance } from 'fastify';
import { HEARTBEAT } from '../../config/sseEvents.js';
import type { Database } from '../db/connection.js';
import { requireSession } from '../middleware/auth.js';
import { sseFrame, subscribe, unsubscribe, type SseConnection } from '../sse/bus.js';
import { AuthService } from '../services/AuthService.js';
import { getEnv } from '../config/env.js';

const HEARTBEAT_FRAME = sseFrame(HEARTBEAT);

export function eventsRoutes(db: Database) {
  return async function (app: FastifyInstance): Promise<void> {
    const authService = new AuthService(db);
    const heartbeatIntervalMs = getEnv().SSE_HEARTBEAT_INTERVAL_MS;

    requireSession(app, db);

    // `app.close()` waits for every open response, and a page holds its
    // stream until it leaves: end them, or the shutdown never finishes (#1680).
    const openStreams = new Set<() => void>();
    app.addHook('preClose', async () => {
      for (const endStream of openStreams) endStream();
    });

    app.get('/api/events', async (request, reply) => {
      // Stream headers. `hijack()` bypasses Fastify's header map, so the
      // global `no-store` default (AC-789) is set here by hand.
      reply.raw.setHeader('Content-Type', 'text/event-stream');
      reply.raw.setHeader('Cache-Control', 'no-store');
      reply.raw.setHeader('Connection', 'keep-alive');
      // At once: a proxy may hold the headers back until the first bytes of
      // the body, and the page gives up a connection that does not open.
      reply.raw.write(HEARTBEAT_FRAME);
      // Hand the response off to the route — Fastify must not try to
      // close it on its own when the async handler returns.
      reply.hijack();
      // The request's own line comes only when the stream ends.
      request.log.info({ req: request }, 'event stream opened');

      // Token is guaranteed present — `authenticate` rejects a missing
      // cookie before the handler runs. Captured here so the heartbeat
      // re-validation does not depend on `request` state surviving.
      const sessionToken = request.cookies.session!;

      const conn: SseConnection = {
        write(chunk: string): void {
          reply.raw.write(chunk);
        },
      };

      // `tickInFlight` mirrors `periodicSweeper.ts`'s `currentSweep`
      // guard — if the previous `isSessionValid` await hasn't resolved
      // by the time the next interval fires, skip the tick rather than
      // stacking unbounded concurrent DB queries on a stalled backend.
      let tickInFlight = false;
      const heartbeat = setInterval(() => {
        if (tickInFlight) return;
        tickInFlight = true;
        void (async () => {
          try {
            let valid = true;
            try {
              valid = await authService.isSessionValid(sessionToken);
            } catch {
              // Transient DB error — check again on the next tick. The
              // heartbeat still goes out: without it the page would drop
              // the connection, which punishes every active subscriber
              // for a backend hiccup.
            }
            if (!valid) {
              endStream();
              return;
            }
            try {
              reply.raw.write(HEARTBEAT_FRAME);
            } catch {
              /* socket gone — close handler tears down */
            }
          } finally {
            tickInFlight = false;
          }
        })();
      }, heartbeatIntervalMs);
      heartbeat.unref();

      const teardown = (): void => {
        clearInterval(heartbeat);
        unsubscribe(conn);
        openStreams.delete(endStream);
      };
      // Not left to the `close` event: a broadcast before it would write to
      // the ended response, which is an error.
      const endStream = (): void => {
        teardown();
        reply.raw.end();
      };
      // `close` fires on tab close, navigation, network drop. `error`
      // covers transport faults that don't trigger a clean close. Both
      // listeners point at the same idempotent `teardown` —
      // `clearInterval` and `Set.delete` accept double-invocation.
      // Listeners are attached BEFORE `subscribe(conn)` so a connection
      // that aborts in the synchronous gap between the two cannot leave
      // a subscriber in the bus until the next broadcast retries it.
      request.raw.on('close', teardown);
      request.raw.on('error', teardown);
      openStreams.add(endStream);
      subscribe(conn);
    });
  };
}
