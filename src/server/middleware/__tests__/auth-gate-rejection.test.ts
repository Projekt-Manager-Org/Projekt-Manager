/**
 * Regression (#1302): a gate that rejects ends the request lifecycle.
 *
 * An async hook that sends instead of throwing lets Fastify carry on to
 * the route handler. A synchronous `onSend` hides that — the response is
 * out before the handler gets its turn — so the fixture registers an
 * async one that awaits, the shape any I/O-bound `onSend` has.
 */

import { afterEach, describe, it, expect, vi } from 'vitest';
import { connect, type AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance, type preHandlerAsyncHookHandler } from 'fastify';
import cookie from '@fastify/cookie';
import type { Database } from '../../db/connection.js';
import { AuthService } from '../../services/AuthService.js';
import { createAuthMiddleware, requirePermission, requireRole, type AuthUser } from '../auth.js';

const db = {} as Database;
const worker = { roles: ['worker'] } as AuthUser;

async function gatedApp(
  gate: preHandlerAsyncHookHandler,
  onSendDelay: () => Promise<unknown>,
  user?: AuthUser,
) {
  const app = Fastify({ logger: false });
  await app.register(cookie);
  if (user) {
    app.addHook('onRequest', async (request) => {
      request.user = user;
    });
  }
  app.addHook('onSend', async (_request, _reply, payload) => {
    await onSendDelay();
    return payload;
  });
  const handler = vi.fn(async () => 'protected');
  app.get('/gated', { preHandler: gate }, handler);
  return { app, handler };
}

const cases = [
  { name: 'session gate, no cookie', gate: createAuthMiddleware(db), status: 401 },
  {
    name: 'session gate, unknown session',
    gate: createAuthMiddleware(db),
    session: 'stale',
    status: 401,
  },
  { name: 'requirePermission, no user', gate: requirePermission('invoice:read'), status: 401 },
  {
    name: 'requirePermission, missing permission',
    gate: requirePermission('invoice:read'),
    user: worker,
    status: 403,
  },
  { name: 'requireRole, no user', gate: requireRole('owner'), status: 401 },
  { name: 'requireRole, missing role', gate: requireRole('owner'), user: worker, status: 403 },
];

let app: FastifyInstance | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  await app?.close();
  app = undefined;
});

describe('a rejecting gate stops the request before the handler', () => {
  it.each(cases)('$name', async ({ gate, user, session, status }) => {
    vi.spyOn(AuthService.prototype, 'resolveSession').mockResolvedValue(null);
    const built = await gatedApp(gate, () => Promise.resolve(), user);
    app = built.app;

    const res = await app.inject({ url: '/gated', cookies: session ? { session } : {} });

    expect(res.statusCode).toBe(status);
    expect(built.handler).not.toHaveBeenCalled();
  });

  // GHSA-xf8g-mcp2-r5vm: a client that hangs up while `onSend` still holds
  // the response made Fastify treat the reply as sent and run the handler.
  it('client disconnects while onSend holds the response', async () => {
    let entered!: () => void;
    const onSendEntered = new Promise<void>((resolve) => (entered = resolve));
    let release!: () => void;
    const onSendReleased = new Promise<void>((resolve) => (release = resolve));
    const built = await gatedApp(createAuthMiddleware(db), () => {
      entered();
      return onSendReleased;
    });
    app = built.app;
    const serverSocketClosed = new Promise<void>((resolve) =>
      app!.server.once('connection', (socket) => socket.once('close', () => resolve())),
    );
    await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = app.server.address() as AddressInfo;

    const socket = connect(port, '127.0.0.1');
    socket.write('GET /gated HTTP/1.1\r\nHost: localhost\r\n\r\n');
    await onSendEntered;
    socket.destroy();
    await serverSocketClosed;
    release();
    await new Promise((resolve) => setImmediate(resolve));

    expect(built.handler).not.toHaveBeenCalled();
  });
});
