/**
 * Boot-time workflow-state guard. `STATE_KEYS` and the `projects_valid_status`
 * CHECK are maintained separately, so a state dropped from the config alone
 * leaves projects the DB still accepts but the app no longer knows (AC-96).
 */

import { STATE_KEYS } from '../config/stateConfig.js';
import type { TransactionalDatabase } from './db/connection.js';
import { findActiveProjectStatuses } from './repositories/project-read.js';

/**
 * Verify that every `status` value in the projects table is present in
 * the configured workflow states. Refuses to start if orphaned statuses
 * exist — prevents silent data loss when states are removed or renamed
 * without a data migration.
 */
export async function validateWorkflowStates(db: TransactionalDatabase): Promise<void> {
  const validSet = new Set<string>(STATE_KEYS);
  const rows = await findActiveProjectStatuses(db);
  const orphaned = rows.filter((r) => !validSet.has(r.status)).map((r) => r.status);
  if (orphaned.length > 0) {
    throw new Error(
      `Refusing to start: ${orphaned.length} project(s) have status values not in the current ` +
        `workflow configuration: ${orphaned.join(', ')}. Run a data migration to reassign these ` +
        `projects before changing the workflow states.`,
    );
  }
}
