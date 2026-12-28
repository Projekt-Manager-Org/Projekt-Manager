/** Messages on a project (data-model.md §5.19): list and add. */

import { randomUUID } from 'node:crypto';
import type { Database } from '../db/connection.js';
import { DB_CONSTRAINTS } from '../db/constraints.js';
import type { AuthUser } from '../middleware/auth.js';
import { getProjectRowById } from '../repositories/project.js';
import {
  getProjectMessage,
  insertProjectMessage,
  listProjectMessages,
} from '../repositories/projectMessage.js';
import { isProjectInScope } from '../repositories/scope.js';
import { projectAuditLabel } from '../../domain/audit.js';
import type { ProjectMessage } from '../../domain/types.js';
import { STRINGS } from '../../config/strings.js';
import { extractPgConstraint, notFound, notPermitted } from '../errors.js';
import { emitMessageChanged } from '../sse/emitters.js';
import { createIdempotent } from './idempotency.js';
import type { ServiceLogger } from './Logger.js';
import { mutate } from './mutate.js';

export class ProjectMessageService {
  constructor(private db: Database) {}

  /** AC-898: an archived project lists its messages like any other. */
  async list(caller: AuthUser, projectId: string): Promise<ProjectMessage[]> {
    await this.requireReachable(caller, projectId);
    return listProjectMessages(this.db, projectId);
  }

  /**
   * AC-896. `input.id` lets a retry after a lost response get the stored
   * message (AC-811, AC-127), also when the project was archived meanwhile.
   */
  async add(
    caller: AuthUser,
    projectId: string,
    input: { id?: string; text: string },
    log: ServiceLogger,
    correlationId: string,
  ): Promise<ProjectMessage> {
    const project = await this.requireReachable(caller, projectId);
    const message = {
      id: input.id ?? randomUUID(),
      projectId: project.id,
      text: input.text,
      createdBy: caller.id,
    };
    return createIdempotent({
      preSelectRow: () => getProjectMessage(this.db, message.id),
      replayFromRow: async (stored) => {
        const same =
          stored.projectId === message.projectId &&
          stored.text === message.text &&
          stored.createdBy?.id === message.createdBy;
        return same ? stored : null;
      },
      insert: () => this.insert(message, log, correlationId),
      isIdRaceConstraint: (c) => c === DB_CONSTRAINTS.projectMessages.pkey || c === null,
      // A message has no other unique key.
      onNonIdRaceConstraint: (err) => {
        throw err;
      },
    });
  }

  private async insert(
    message: { id: string; projectId: string; text: string; createdBy: string },
    log: ServiceLogger,
    correlationId: string,
  ): Promise<ProjectMessage> {
    try {
      const stored = await mutate(
        this.db,
        { actorKind: 'user', actorId: message.createdBy, correlationId },
        {
          entityType: 'project_message',
          action: 'message:add',
          run: async (tx) => {
            const project = await getProjectRowById(tx, message.projectId);
            // AC-826
            if (!project || project.deleted) throw notFound(STRINGS.entities.project);
            await insertProjectMessage(tx, message);
            // No part of the text goes into the entry (AC-905).
            return {
              entityId: message.id,
              value: (await getProjectMessage(tx, message.id))!,
              before: {},
              after: {},
              ancestorEntityType: 'project',
              ancestorEntityId: project.id,
              ancestorEntityLabel: projectAuditLabel(project),
            };
          },
        },
      );
      emitMessageChanged();
      log.info({ messageId: message.id, projectId: message.projectId }, 'project_message_added');
      return stored;
    } catch (err) {
      // The project was permanently deleted after it was read above.
      if (extractPgConstraint(err) === DB_CONSTRAINTS.projectMessages.projectFk) {
        throw notFound(STRINGS.entities.project);
      }
      throw err;
    }
  }

  private async requireReachable(caller: AuthUser, projectId: string) {
    const project = await getProjectRowById(this.db, projectId);
    if (!project) throw notFound(STRINGS.entities.project);
    if (!(await isProjectInScope(this.db, caller, project.id))) throw notPermitted();
    return project;
  }
}
