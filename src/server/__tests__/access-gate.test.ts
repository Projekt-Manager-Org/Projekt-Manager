/**
 * Who reaches which route (AC-574, AC-576), for every route `buildApp()`
 * registers. The needs below are api.md §14.3's map, written by hand: derived
 * from the gates, they would agree with a wrong one. A route in neither table
 * fails.
 *
 * The probed app keeps the gates and replaces the handlers with a stub:
 * admitted answers 200, and nothing is written. Schema validation runs before
 * the gates, so it is off; otherwise each route would need a valid body.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance, InjectOptions, RouteOptions } from 'fastify';
import { startApp, stopApp, createTestUserSession } from '../../test/api-helpers.js';
import {
  classificationGaps,
  recordRoutes,
  routeKeys,
  withoutAutoHeadRoutes,
} from '../../../scripts/lib/route-introspection.js';
import { hasPermission, type Permission } from '../../config/permissions.js';
import { ROLE_KEYS } from '../../config/roleKeys.js';

const SESSION = 'any session';
const OWNER = 'role owner';
type Need = Permission | typeof SESSION | typeof OWNER;

const PUBLIC = [
  'OPTIONS *',
  'GET /api/health',
  'POST /api/auth/login',
  'GET /api/push/vapid-public-key',
];

const NEEDS: Record<string, Need> = {
  // Projects
  'GET /api/projects': 'project:read',
  'GET /api/projects/:id': 'project:read',
  'GET /api/projects/next-number': 'project:create',
  'GET /api/workers': 'project:read',
  'POST /api/projects': 'project:create',
  'PATCH /api/projects/:id': 'project:update',
  'PATCH /api/projects/:id/dates': 'project:dates',
  'POST /api/projects/:id/transition/forward': 'project:transition',
  'POST /api/projects/:id/transition/backward': 'project:transition',
  'DELETE /api/projects/:id': 'project:delete',
  'POST /api/projects/:id/restore': 'project:delete',
  'DELETE /api/projects/:id/purge': 'project:purge',
  // Customers
  'GET /api/customers': 'customer:read',
  'GET /api/customers/:id': 'customer:read',
  'POST /api/customers': 'customer:write',
  'PATCH /api/customers/:id': 'customer:write',
  'GET /api/extract/status': 'customer:write',
  'POST /api/extract': 'customer:write',
  'DELETE /api/customers/:id': 'customer:delete',
  // Attachments
  'GET /api/projects/:id/attachments': 'attachment:read',
  'GET /api/projects/:id/attachments/:attId/download-url': 'attachment:read',
  'POST /api/projects/:id/attachments/bulk-fetch': 'attachment:read',
  'POST /api/projects/:id/attachments/init': 'attachment:write',
  'POST /api/projects/:id/attachments/:attId/sign': 'attachment:write',
  'POST /api/projects/:id/attachments/:attId/complete': 'attachment:write',
  'DELETE /api/projects/:id/attachments/:attId': 'attachment:hide',
  'GET /api/projects/:id/attachments/trash': 'attachment:trash',
  'POST /api/projects/:id/attachments/:attId/restore': 'attachment:trash',
  // Project messages
  'GET /api/projects/:id/messages': 'project:read',
  'POST /api/projects/:id/messages': 'message:write',
  // Invoices
  'GET /api/invoices': 'invoice:read',
  'GET /api/invoices/years': 'invoice:read',
  'GET /api/invoices/:id': 'invoice:read',
  'GET /api/invoices/:id/pdf': 'invoice:read',
  'POST /api/invoices/export': 'invoice:read',
  'POST /api/invoices': 'invoice:write',
  'PATCH /api/invoices/:id': 'invoice:write',
  'DELETE /api/invoices/:id': 'invoice:write',
  'POST /api/invoices/:id/issue': 'invoice:write',
  'POST /api/invoices/:id/cancel': 'invoice:write',
  // Company profile
  'GET /api/company-profile': SESSION,
  'PUT /api/company-profile': OWNER,
  // Users
  'GET /api/users': 'user:read',
  'GET /api/users/:id': 'user:read',
  'POST /api/users': 'user:manage',
  'PATCH /api/users/:id': 'user:manage',
  'POST /api/users/:id/deactivate': 'user:manage',
  'POST /api/users/:id/reactivate': 'user:manage',
  'POST /api/users/:id/reset-password': 'user:manage',
  'DELETE /api/users/:id': 'user:delete',
  // Own account
  'POST /api/auth/change-password': 'auth:change-password',
  'GET /api/auth/me': SESSION,
  'PATCH /api/auth/me': SESSION,
  'POST /api/auth/logout': SESSION,
  'GET /api/push-subscriptions/status': SESSION,
  'POST /api/push-subscriptions': SESSION,
  'DELETE /api/push-subscriptions': SESSION,
  'DELETE /api/push-subscriptions/:id': SESSION,
  'GET /api/events': SESSION,
  // Data
  'POST /api/export-jobs': 'data:export',
  'GET /api/export-jobs': 'data:export',
  'GET /api/export-jobs/:id': 'data:export',
  'GET /api/export-jobs/:id/download': 'data:export',
  'GET /api/storage-usage': 'data:export',
  'POST /api/import-jobs': 'data:restore',
  'GET /api/import-jobs': 'data:restore',
  'GET /api/import-jobs/:id': 'data:restore',
  'HEAD /api/import-jobs/:id/archive': 'data:restore',
  'PATCH /api/import-jobs/:id/archive': 'data:restore',
  // Audit log
  'GET /api/audit': 'audit:read',
  'GET /api/audit/:id': 'audit:read',
  // Notification rules
  'GET /api/notification-rules': 'notifications:manage',
  'GET /api/notification-rules/:id': 'notifications:manage',
  'POST /api/notification-rules': 'notifications:manage',
  'PATCH /api/notification-rules/:id': 'notifications:manage',
  'DELETE /api/notification-rules/:id': 'notifications:manage',
};

let app: FastifyInstance;
let routes: RouteOptions[];
const CALLERS: Record<string, string[]> = {
  ...Object.fromEntries(ROLE_KEYS.map((role) => [role, [role]])),
  // Every role may read projects, customers and attachments: only this
  // caller misses those gates.
  'no role': [],
  // The second role counts as much as the first.
  'worker + owner': ['worker', 'owner'],
};

/** One stub for all: a GET and its automatic HEAD share a handler. */
const admit = async () => ({ admitted: true });
const tokens = new Map<string, string>();

beforeAll(async () => {
  app = await startApp({
    beforeReady: (instance) => {
      routes = recordRoutes(instance);
      instance.addHook('onRoute', (route) => {
        route.handler = admit;
      });
      instance.setValidatorCompiler(() => () => true);
    },
  });
  for (const [caller, roles] of Object.entries(CALLERS)) {
    tokens.set(caller, (await createTestUserSession({ roles })).token);
  }
});

afterAll(async () => {
  await stopApp();
});

function probe(key: string, token?: string) {
  const [method, url] = key.split(' ') as [NonNullable<InjectOptions['method']>, string];
  return app.inject({
    method,
    url: url.replace(/:\w+/g, '00000000-0000-4000-8000-000000000000'),
    headers: token ? { cookie: `session=${token}` } : {},
  });
}

it('every route is listed, and every listed route exists', () => {
  const { unclassified, stale } = classificationGaps(
    withoutAutoHeadRoutes(routes).flatMap(routeKeys),
    [...PUBLIC, ...Object.keys(NEEDS)],
  );
  expect({ unclassified, stale }).toEqual({ unclassified: [], stale: [] });
});

describe('AC-574: a request without a session is refused as an authentication error', () => {
  it.each(Object.keys(NEEDS))('%s', async (key) => {
    const res = await probe(key);
    expect(res.statusCode).toBe(401);
    if (!key.startsWith('HEAD')) expect(res.json().code).toBe('UNAUTHENTICATED');
  });
});

describe('AC-576: a caller without the listed need is refused as an authorization error', () => {
  it.each(Object.entries(NEEDS))('%s needs %s', async (key, need) => {
    for (const [caller, roles] of Object.entries(CALLERS)) {
      const admitted =
        need === SESSION ||
        (need === OWNER
          ? roles.includes('owner')
          : roles.some((role) => hasPermission([role], need)));
      const res = await probe(key, tokens.get(caller));
      expect(res.statusCode, caller).toBe(admitted ? 200 : 403);
      if (!admitted && !key.startsWith('HEAD')) {
        expect(res.json().code, caller).toBe('NOT_PERMITTED');
      }
    }
  });
});
