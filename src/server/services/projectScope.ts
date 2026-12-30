/** The project a caller names, if they may see it. */

import type { Database } from '../db/connection.js';
import type { AuthUser } from '../middleware/auth.js';
import { getProjectRowById } from '../repositories/project.js';
import { isProjectInScope } from '../repositories/scope.js';
import { STRINGS } from '../../config/strings.js';
import { notFound, notPermitted } from '../errors.js';

/** Throws 404 if there is no such project, 403 if it is out of the caller's scope (AC-767). */
export async function requireProjectInScope(db: Database, caller: AuthUser, projectId: string) {
  const project = await getProjectRowById(db, projectId);
  if (!project) throw notFound(STRINGS.entities.project);
  if (!(await isProjectInScope(db, caller, project.id))) throw notPermitted();
  return project;
}
