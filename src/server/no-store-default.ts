/**
 * AC-789: every response tells the browser and any cache on the way not
 * to store it, so protected data does not outlive the session in a disk
 * cache.
 *
 * Deny by default, on every request rather than a URL prefix: the router
 * matches the decoded path, so `/%61pi/projects` reaches the same handler
 * as `/api/projects` and a prefix test on the raw URL would miss it.
 *
 * Set in `onRequest`, before any route runs, so a response with a
 * deliberate policy of its own replaces it: static files
 * (`staticCache.ts`) and the VAPID public key (`routes/push.ts`). A
 * hijacked reply writes its headers itself and sets the value there
 * (`routes/events.ts`).
 */

import type { FastifyInstance } from 'fastify';

export function installNoStoreDefault(app: FastifyInstance): void {
  app.addHook('onRequest', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
  });
}
