/**
 * Boot-time workflow-state guard. `STATE_KEYS` and the `projects_valid_status`
 * CHECK are maintained separately, so a state dropped from the config alone
 * leaves projects the DB still accepts but the app no longer knows (AC-96).
 */

import { STATE_KEYS } from '../config/stateConfig.js';
import type { TransactionalDatabase } from './db/connection.js';
import { findProjectStatuses } from './repositories/project-read.js';

/**
 * Refuses to start while any project, archived included, holds a status
 * outside the configured workflow states: such a project is invisible on
 * the board and cannot transition, and restoring an archived one brings
 * the unknown status back.
 */
export async function validateWorkflowStates(db: TransactionalDatabase): Promise<void> {
  const validSet = new Set<string>(STATE_KEYS);
  const rows = await findProjectStatuses(db);
  const orphaned = rows.filter((r) => !validSet.has(r.status)).map((r) => r.status);
  if (orphaned.length > 0) {
    throw new Error(
      `Refusing to start: projects (archived included) hold status values not in the current ` +
        `workflow configuration: ${orphaned.join(', ')}. Run a data migration to reassign these ` +
        `projects before changing the workflow states.`,
    );
  }
}
