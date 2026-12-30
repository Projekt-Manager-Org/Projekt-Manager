/**
 * The caller's own unread marks (data-model.md §5.20): list and end. The user
 * is always the session's (AC-931). `notification-publisher.ts` adds the marks.
 *
 * Written outside `mutate()`: a mark is not audited (AC-862).
 */

import type { Database } from '../db/connection.js';
import type { AuthUser } from '../middleware/auth.js';
import { deleteUnreadMark, listUnreadProjectIds } from '../repositories/projectUnread.js';
import { requireProjectInScope } from './projectScope.js';
import { emitUnreadChanged } from '../sse/emitters.js';

export class ProjectUnreadService {
  constructor(private db: Database) {}

  async list(caller: AuthUser): Promise<string[]> {
    return listUnreadProjectIds(this.db, caller);
  }

  async end(caller: AuthUser, projectId: string): Promise<void> {
    await requireProjectInScope(this.db, caller, projectId);
    if (await deleteUnreadMark(this.db, caller.id, projectId)) emitUnreadChanged();
  }
}
