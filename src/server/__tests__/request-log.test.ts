/**
 * The log lines of a request (#1589): one per request, found again from the
 * audit entries it wrote.
 */

import { get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { authPost, getApp, getDb, login, startApp, stopApp } from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { buildApp } from '../app.js';
import { auditLog } from '../db/schema.js';
import { createLogger } from '../logger.js';

interface Line {
  msg: string;
  reqId?: string;
  req?: { method: string; url: string };
  res?: { statusCode: number };
}

const written: string[] = [];
const lines = () => written.map((l) => JSON.parse(l) as Line);
const requestLines = () => lines().filter((l) => l.req);
let token: string;

beforeAll(async () => {
  await startApp({ logStream: { write: (line) => void written.push(line) } });
  token = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
});

afterAll(stopApp);

beforeEach(() => {
  written.length = 0;
});

it('#1589: logs one line per request, naming the URL and the status', async () => {
  const res = await getApp().inject({ method: 'GET', url: '/api/projects' });
  expect(res.statusCode).toBe(401);
  expect(requestLines()).toEqual([
    expect.objectContaining({
      level: 'info',
      req: expect.objectContaining({ method: 'GET', url: '/api/projects' }),
      res: { statusCode: 401 },
    }),
  ]);
});

it('#1589: names the log line of a request in its response', async () => {
  const res = await getApp().inject({ method: 'GET', url: '/api/projects' });
  expect(res.statusCode).toBe(401);
  expect(requestLines()).toEqual([expect.objectContaining({ reqId: res.headers['x-request-id'] })]);
});

it('#1589: logs a request for the event stream when it opens', async () => {
  const res = await getApp().inject({
    method: 'GET',
    url: '/api/events',
    headers: { cookie: `session=${token}` },
    payloadAsStream: true,
  });
  res.stream().destroy();
  expect(res.statusCode).toBe(200);
  expect(requestLines()).toEqual([
    expect.objectContaining({ req: expect.objectContaining({ url: '/api/events' }) }),
  ]);
  expect(written.join('')).not.toContain(token);
});

it('#1589: logs a request whose client is gone before the answer', async () => {
  const own: string[] = [];
  const app = buildApp({ logger: createLogger({ stream: { write: (l) => void own.push(l) } }) });
  // Never answers; the client leaves as soon as the request has arrived.
  app.get('/api/test-pending', () => {
    client.destroy();
    return new Promise(() => {});
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = app.server.address() as AddressInfo;
  const client = get({ port, host: '127.0.0.1', path: '/api/test-pending' });
  client.on('error', () => {});

  const found = () => own.map((l) => JSON.parse(l) as Line).filter((l) => l.req);
  await vi.waitFor(() => expect(found()).not.toHaveLength(0));
  await app.close();
  expect(found()).toEqual([
    expect.objectContaining({
      msg: 'request aborted',
      req: expect.objectContaining({
        method: 'GET',
        url: '/api/test-pending',
        remoteAddress: '127.0.0.1',
      }),
    }),
  ]);
});

it('#1589: gives the audit entry of a change the id of its log lines', async () => {
  const created = await authPost(token, '/api/customers', { name: 'Kunde 1589' });
  expect(created.statusCode).toBe(201);

  const [entry] = await getDb()
    .select({ correlationId: auditLog.correlationId })
    .from(auditLog)
    .where(eq(auditLog.entityId, created.json().id));
  const found = lines().filter((l) => l.reqId === entry!.correlationId);
  expect(found.map((l) => l.msg)).toEqual(['customer_created', 'request completed']);
});

it('#1589: repeats no request id after a restart', async () => {
  const idsOf = async (): Promise<(string | undefined)[]> => {
    const own: string[] = [];
    const app: FastifyInstance = buildApp({
      logger: createLogger({ stream: { write: (l) => void own.push(l) } }),
    });
    await app.inject({ method: 'GET', url: '/api/health' });
    await app.inject({ method: 'GET', url: '/api/health' });
    await app.close();
    return own.map((l) => (JSON.parse(l) as Line).reqId).filter((id) => id !== undefined);
  };
  const ids = [...(await idsOf()), ...(await idsOf())];
  expect(ids).toHaveLength(4);
  expect(new Set(ids).size).toBe(4);
});
