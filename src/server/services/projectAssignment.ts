/** The end of a worker's assignment to a project, with its audit entry (AC-623). */

import type { TxHandle } from '../db/connection.js';
import { getUserDisplayName, removeProjectWorker } from '../repositories/project.js';
import { projectAuditLabel } from '../../domain/audit.js';
import type { AuditLogRow } from './audit-publisher.js';
import { mutateInTx, type MutateContext } from './mutate.js';

export async function endAssignment(
  tx: TxHandle,
  ctx: MutateContext,
  project: { id: string; number: string; title: string },
  userId: string,
): Promise<AuditLogRow> {
  const { auditRow } = await mutateInTx(tx, ctx, {
    entityType: 'project_worker',
    action: 'delete',
    run: async (innerTx) => {
      const displayName = await getUserDisplayName(innerTx, userId);
      await removeProjectWorker(innerTx, project.id, userId);
      return {
        entityId: project.id,
        entityLabel: displayName,
        value: null,
        before: { projectId: project.id, userId, displayName },
        after: {},
        ancestorEntityType: 'project',
        ancestorEntityId: project.id,
        ancestorEntityLabel: projectAuditLabel(project),
      };
    },
  });
  return auditRow;
}
