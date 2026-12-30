/** The caller's unread marks (data-model.md §5.20): list, and end one by viewing the project. */

import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/connection.js';
import { requireSession } from '../middleware/auth.js';
import { ProjectUnreadService } from '../services/ProjectUnreadService.js';

export function projectUnreadRoutes(db: Database) {
  return async function (app: FastifyInstance): Promise<void> {
    const service = new ProjectUnreadService(db);

    requireSession(app, db);

    app.get('/api/projects/unread', async (request, reply) =>
      reply.code(200).send({ projectIds: await service.list(request.user!) }),
    );

    app.delete(
      '/api/projects/:id/unread',
      {
        schema: {
          params: {
            type: 'object',
            required: ['id'],
            properties: { id: { type: 'string', format: 'uuid' } },
          },
        },
      },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        await service.end(request.user!, id);
        return reply.code(204).send();
      },
    );
  };
}
