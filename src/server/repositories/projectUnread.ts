/** Unread marks (data-model.md §5.20): one row per user and project they have not viewed. */

import { and, eq } from 'drizzle-orm';
import type { TransactionalDatabase } from '../db/connection.js';
import { projects, projectUnread } from '../db/schema.js';
import type { AuthUser } from '../middleware/auth.js';
import { projectScopeForCaller } from './scope.js';

/** The projects unread for the caller, of those they may see. */
export async function listUnreadProjectIds(
  db: TransactionalDatabase,
  caller: AuthUser,
): Promise<string[]> {
  const rows = await db
    .select({ projectId: projectUnread.projectId })
    .from(projectUnread)
    .innerJoin(projects, eq(projects.id, projectUnread.projectId))
    .where(and(eq(projectUnread.userId, caller.id), projectScopeForCaller(caller) ?? undefined));
  return rows.map((row) => row.projectId);
}

export async function insertUnreadMarks(
  db: TransactionalDatabase,
  projectId: string,
  userIds: readonly string[],
): Promise<void> {
  await db
    .insert(projectUnread)
    .values(userIds.map((userId) => ({ userId, projectId })))
    .onConflictDoNothing();
}

/** Resolves to whether there was a mark. */
export async function deleteUnreadMark(
  db: TransactionalDatabase,
  userId: string,
  projectId: string,
): Promise<boolean> {
  const deleted = await db
    .delete(projectUnread)
    .where(and(eq(projectUnread.userId, userId), eq(projectUnread.projectId, projectId)))
    .returning({ projectId: projectUnread.projectId });
  return deleted.length > 0;
}
