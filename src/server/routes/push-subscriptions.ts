/**
 * Push subscription routes — AC-654, ADR-0023.
 *
 * Authenticated self-scope. `userId` is derived from the session (AC-654).
 *
 * Operations:
 *   POST   /api/push-subscriptions/status      — is the endpoint mine (AC-679)
 *   POST   /api/push-subscriptions             — subscribe (upsert)
 *   POST   /api/push-subscriptions/unsubscribe — unsubscribe by endpoint
 *   DELETE /api/push-subscriptions/:id         — unsubscribe by id
 *
 * The endpoint travels in the body, never in the URL: the app and the
 * reverse proxy log URLs (#1589).
 */

import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/connection.js';
import { requireSession } from '../middleware/auth.js';
import { getRateLimit } from '../config/index.js';
import {
  PushSubscriptionService,
  PUSH_ENDPOINT_MAX_LENGTH,
} from '../services/PushSubscriptionService.js';

/** The body that names a device by its endpoint. */
const DEVICE_BODY = {
  type: 'object',
  required: ['endpoint'],
  additionalProperties: false,
  properties: {
    endpoint: { type: 'string', minLength: 1, maxLength: PUSH_ENDPOINT_MAX_LENGTH },
  },
};

export function pushSubscriptionRoutes(db: Database) {
  return async function (app: FastifyInstance): Promise<void> {
    const service = new PushSubscriptionService(db);

    requireSession(app, db);

    app.post(
      '/api/push-subscriptions/status',
      { schema: { body: DEVICE_BODY } },
      async (request, reply) => {
        const { endpoint } = request.body as { endpoint: string };
        const registered = await service.isRegistered(request.user!.id, endpoint);
        return reply.code(200).send({ registered });
      },
    );

    app.post(
      '/api/push-subscriptions',
      {
        schema: {
          body: {
            type: 'object',
            required: ['endpoint', 'keys'],
            additionalProperties: false,
            properties: {
              endpoint: {
                type: 'string',
                minLength: 1,
                maxLength: PUSH_ENDPOINT_MAX_LENGTH,
                format: 'uri',
              },
              keys: {
                type: 'object',
                required: ['p256dh', 'auth'],
                additionalProperties: false,
                properties: {
                  p256dh: { type: 'string', minLength: 1, maxLength: 512 },
                  auth: { type: 'string', minLength: 1, maxLength: 512 },
                },
              },
              userAgent: { type: ['string', 'null'] },
            },
          },
        },
        config: {
          rateLimit: getRateLimit().subscriptionMutate,
        },
      },
      async (request, reply) => {
        const body = request.body as {
          endpoint: string;
          keys: { p256dh: string; auth: string };
          userAgent?: string | null;
        };
        const result = await service.subscribe(request.user!.id, {
          endpoint: body.endpoint,
          keys: body.keys,
          userAgent: body.userAgent ?? null,
        });
        return reply.code(201).send(result);
      },
    );

    // By endpoint, the key the client holds. Not a DELETE: its body has no
    // defined semantics (RFC 9110 §9.3.5).
    app.post(
      '/api/push-subscriptions/unsubscribe',
      {
        schema: { body: DEVICE_BODY },
        config: {
          rateLimit: getRateLimit().subscriptionMutate,
        },
      },
      async (request, reply) => {
        const { endpoint } = request.body as { endpoint: string };
        await service.unsubscribeByEndpoint(request.user!.id, endpoint);
        return reply.code(204).send();
      },
    );

    app.delete(
      '/api/push-subscriptions/:id',
      {
        schema: {
          params: {
            type: 'object',
            required: ['id'],
            properties: { id: { type: 'string', format: 'uuid' } },
          },
        },
        config: {
          rateLimit: getRateLimit().subscriptionMutate,
        },
      },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        await service.unsubscribeById(request.user!.id, id);
        return reply.code(204).send();
      },
    );
  };
}
