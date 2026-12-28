/** Messages on a project (data-model.md §5.19): list and add. */

import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/connection.js';
import { MESSAGE_TEXT_MAX, MESSAGE_TEXT_PATTERN } from '../../domain/projectMessages.js';
import { requirePermission, requireSession } from '../middleware/auth.js';
import { ProjectMessageService } from '../services/ProjectMessageService.js';

const params = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', format: 'uuid' } },
};

export function projectMessageRoutes(db: Database) {
  return async function (app: FastifyInstance): Promise<void> {
    const service = new ProjectMessageService(db);

    requireSession(app, db);

    app.get(
      '/api/projects/:id/messages',
      { schema: { params }, preHandler: requirePermission('project:read') },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        return reply.code(200).send({ data: await service.list(request.user!, id) });
      },
    );

    app.post(
      '/api/projects/:id/messages',
      {
        schema: {
          params,
          body: {
            type: 'object',
            required: ['text'],
            // Author and time are the server's (AC-896).
            additionalProperties: false,
            properties: {
              id: { type: 'string', format: 'uuid' },
              text: {
                type: 'string',
                pattern: MESSAGE_TEXT_PATTERN,
                maxLength: MESSAGE_TEXT_MAX,
              },
            },
          },
        },
        preHandler: requirePermission('message:write'),
      },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        const body = request.body as { id?: string; text: string };
        const message = await service.add(request.user!, id, body, request.log, request.id);
        return reply.code(201).send(message);
      },
    );
  };
}
