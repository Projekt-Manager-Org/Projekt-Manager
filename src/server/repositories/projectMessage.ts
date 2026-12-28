/** Project-message repository (data-model.md §5.19). Rows are only ever added. */

import { asc, eq } from 'drizzle-orm';
import type { MutatingDatabase, TransactionalDatabase } from '../db/connection.js';
import { projectMessages, users } from '../db/schema.js';
import type { ProjectMessage } from '../../domain/types.js';

function selectMessages(db: TransactionalDatabase) {
  return db
    .select({ message: projectMessages, authorName: users.displayName })
    .from(projectMessages)
    .leftJoin(users, eq(users.id, projectMessages.createdBy))
    .$dynamic();
}

function toMessage({
  message,
  authorName,
}: {
  message: typeof projectMessages.$inferSelect;
  authorName: string | null;
}): ProjectMessage {
  return {
    id: message.id,
    projectId: message.projectId,
    text: message.text,
    createdAt: message.createdAt.toISOString(),
    createdBy:
      message.createdBy !== null && authorName !== null
        ? { id: message.createdBy, displayName: authorName }
        : null,
  };
}

/** Oldest first (AC-898). The caller decides whether the project is in scope. */
export async function listProjectMessages(
  db: TransactionalDatabase,
  projectId: string,
): Promise<ProjectMessage[]> {
  const rows = await selectMessages(db)
    .where(eq(projectMessages.projectId, projectId))
    .orderBy(asc(projectMessages.createdAt), asc(projectMessages.id));
  return rows.map(toMessage);
}

export async function getProjectMessage(
  db: TransactionalDatabase,
  id: string,
): Promise<ProjectMessage | null> {
  const [row] = await selectMessages(db).where(eq(projectMessages.id, id));
  return row ? toMessage(row) : null;
}

export async function insertProjectMessage(
  tx: MutatingDatabase,
  message: { id: string; projectId: string; text: string; createdBy: string },
): Promise<void> {
  await tx.insert(projectMessages).values(message);
}
