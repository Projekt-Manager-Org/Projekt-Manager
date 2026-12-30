/**
 * User management service — business logic for user CRUD, deactivation,
 * reactivation, and admin password reset.
 *
 * Every mutation routes through `mutate()` (ADR-0021). Sessions are a
 * transport-layer artifact, not an audited domain entity — their cascade
 * on deactivate/delete is part of the same transaction but is NOT
 * accompanied by an audit row (the user-entity row already captures
 * "user deactivated" or "user deleted" and that is what the activity
 * feed surfaces).
 */

import type { Database } from '../db/connection.js';

import {
  findById,
  listUsers as listUsersRepo,
  listAssignableWorkers as listAssignableWorkersRepo,
  createUser as createUserRepo,
  updateUser as updateUserRepo,
  deleteUser as deleteUserRepo,
  deactivateUser as deactivateUserRepo,
  reactivateUser as reactivateUserRepo,
  changePassword as changePasswordRepo,
  getUserRowForDelete,
  toUserResponse,
} from '../repositories/user.js';
import {
  countIssuedOrCancelledForUser,
  lockInvoicesReferencingUser,
} from '../repositories/invoice-read.js';
import { countAssignmentsOfUser, lockAssignmentsOfUser } from '../repositories/project-read.js';
import { deleteSessionsByUserId } from '../repositories/session.js';
import { deletePushSubscriptionsByUserId } from '../repositories/pushSubscription.js';
import { hashPassword } from '../password.js';
import { checkPasswordPolicy } from '../config/password-policy.js';
import { STRINGS } from '../../config/strings.js';
import type { AuditFields } from '../../config/auditFieldLabels.js';
import { hasPermission } from '../../config/permissions.js';
import {
  notFound,
  validationError,
  conflict,
  extractSqlState,
  userHasInvoices,
} from '../errors.js';
import type { ServiceLogger } from './Logger.js';
import type { AuditLogRow } from './audit-publisher.js';
import { dispatchAuditRows, mutate, mutateInTx } from './mutate.js';
import { endAssignment } from './projectAssignment.js';
import { emitMessageChanged, emitProjectChanged } from '../sse/emitters.js';

export class UserService {
  constructor(private db: Database) {}

  async listUsers() {
    return listUsersRepo(this.db);
  }

  /**
   * Pool of users assignable as project Mitarbeiter (active + worker
   * role). Used by the project-management filter dropdown via
   * `GET /api/workers`. Minimal `{userId, displayName}` shape — never
   * leaks email / roles / other admin-only fields.
   */
  async listAssignableWorkers() {
    return listAssignableWorkersRepo(this.db);
  }

  async getUser(id: string) {
    const user = await findById(this.db, id);
    if (!user) throw notFound(STRINGS.entities.user);
    // The warning before a delete names the count (AC-874).
    return {
      ...toUserResponse(user),
      assignedProjectCount: await countAssignmentsOfUser(this.db, id),
    };
  }

  async createUser(
    data: {
      username: string;
      displayName: string;
      password: string;
      roles: string[];
      email?: string | null;
    },
    actorId: string,
    log: ServiceLogger,
    correlationId?: string | null,
  ) {
    // Password policy
    const violation = checkPasswordPolicy(data.password);
    if (violation) {
      switch (violation.code) {
        case 'too_short':
          throw validationError(STRINGS.password.tooShort);
        case 'too_long':
          throw validationError(STRINGS.password.tooLong);
        case 'blocklist':
          throw validationError(STRINGS.password.tooCommon);
      }
    }

    const passwordHash = await hashPassword(data.password);

    try {
      const user = await mutate(
        this.db,
        { actorKind: 'user', actorId, correlationId: correlationId ?? null },
        {
          entityType: 'user',
          action: 'create',
          run: async (tx) => {
            const row = await createUserRepo(tx, {
              username: data.username,
              displayName: data.displayName,
              passwordHash,
              roles: data.roles,
              email: data.email ?? null,
              createdBy: actorId,
              updatedBy: actorId,
            });
            return {
              entityId: row.id,
              entityLabel: row.displayName,
              value: row,
              before: {},
              // passwordHash is deliberately excluded — audit rows are
              // visible to privileged readers but must never carry
              // credentials (data-model.md §5.10 "not the full row" +
              // secure-by-default).
              after: {
                username: row.username,
                displayName: row.displayName,
                roles: row.roles,
                email: row.email,
                active: row.active,
              },
            };
          },
        },
      );
      log.info({ userId: user.id, username: data.username }, 'user_created');
      return user;
    } catch (err) {
      if (extractSqlState(err) === '23505') {
        throw conflict(STRINGS.users.duplicateUsername);
      }
      throw err;
    }
  }

  async updateUser(
    id: string,
    data: {
      displayName?: string;
      roles?: string[];
      email?: string | null;
    },
    actorId: string,
    log: ServiceLogger,
    correlationId?: string | null,
  ) {
    const user = await mutate(
      this.db,
      { actorKind: 'user', actorId, correlationId: correlationId ?? null },
      {
        entityType: 'user',
        action: 'update',
        run: async (tx) => {
          const prior = await findById(tx, id);
          if (!prior) throw notFound(STRINGS.entities.user);
          // AC-575: a user cannot remove their own `user:manage`. Compared on the
          // stored id: the path id may differ in case and still match the row.
          if (prior.id === actorId && data.roles && !hasPermission(data.roles, 'user:manage')) {
            throw validationError(STRINGS.users.cannotDropOwnUserManage);
          }

          const updated = await updateUserRepo(tx, id, actorId, data);
          if (!updated) throw notFound(STRINGS.entities.user);

          const before: AuditFields = {};
          const after: AuditFields = {};
          if (data.displayName !== undefined) {
            before.displayName = prior.displayName;
            after.displayName = updated.displayName;
          }
          if (data.roles !== undefined) {
            before.roles = prior.roles;
            after.roles = updated.roles;
          }
          if ('email' in data) {
            before.email = prior.email ?? null;
            after.email = updated.email ?? null;
          }

          return {
            entityId: id,
            entityLabel: updated.displayName,
            value: updated,
            before,
            after,
          };
        },
      },
    );
    // Post-commit: project reads carry assigned workers' display names, and
    // messages their author's (AC-833).
    if (data.displayName !== undefined) {
      emitProjectChanged();
      emitMessageChanged();
    }
    log.info({ userId: id }, 'user_updated');
    return user;
  }

  async deactivateUser(
    id: string,
    actorId: string,
    log: ServiceLogger,
    correlationId?: string | null,
  ) {
    // Atomic: deactivation + session invalidation in one transaction via
    // mutate(). Session rows are not audited (not in AuditEntityType).
    const user = await mutate(
      this.db,
      { actorKind: 'user', actorId, correlationId: correlationId ?? null },
      {
        entityType: 'user',
        action: 'deactivate',
        run: async (tx) => {
          const prior = await findById(tx, id);
          if (!prior) throw notFound(STRINGS.entities.user);
          // AC-68. Compared on the stored id: the path id may differ in case
          // and still match the row.
          if (prior.id === actorId) throw validationError(STRINGS.users.cannotDeactivateSelf);

          const result = await deactivateUserRepo(tx, id, actorId);
          if (!result) throw notFound(STRINGS.entities.user);
          await deleteSessionsByUserId(tx, id);

          return {
            entityId: id,
            entityLabel: result.displayName,
            value: result,
            before: { active: prior.active },
            after: { active: result.active },
          };
        },
      },
    );

    log.info({ userId: id }, 'user_deactivated');
    return user;
  }

  async reactivateUser(
    id: string,
    actorId: string,
    log: ServiceLogger,
    correlationId?: string | null,
  ) {
    const result = await mutate(
      this.db,
      { actorKind: 'user', actorId, correlationId: correlationId ?? null },
      {
        entityType: 'user',
        action: 'reactivate',
        run: async (tx) => {
          const prior = await findById(tx, id);
          if (!prior) throw notFound(STRINGS.entities.user);

          const updated = await reactivateUserRepo(tx, id, actorId);
          if (!updated) throw notFound(STRINGS.entities.user);

          return {
            entityId: id,
            entityLabel: updated.displayName,
            value: updated,
            before: { active: prior.active },
            after: { active: updated.active },
          };
        },
      },
    );
    log.info({ userId: id }, 'user_reactivated');
    return result;
  }

  async deleteUser(id: string, actorId: string, log: ServiceLogger, correlationId?: string | null) {
    const ctx = { actorKind: 'user' as const, actorId, correlationId: correlationId ?? null };
    // Without the entries of archived projects: those fire no event (data-model.md §5.11).
    const toDispatch: AuditLogRow[] = [];

    await this.db.transaction(async (tx) => {
      // AC-560: issued / cancelled invoices are frozen (§6.14), so
      // the FK's SET NULL on their author columns must not run.
      // Invoices first, then the user: see the lock helpers.
      await lockInvoicesReferencingUser(tx, id);
      const prior = await getUserRowForDelete(tx, id);
      if (!prior) throw notFound(STRINGS.entities.user);
      // AC-558, compared on the stored id like AC-68 above.
      if (prior.id === actorId) throw validationError(STRINGS.users.cannotDeleteSelf);

      const invoiceCount = await countIssuedOrCancelledForUser(tx, id);
      if (invoiceCount > 0) throw userHasInvoices({ invoiceCount });

      // The FK's cascade would end the assignments without an entry (AC-623).
      for (const project of await lockAssignmentsOfUser(tx, id)) {
        const auditRow = await endAssignment(tx, ctx, project, id);
        if (!project.deleted) toDispatch.push(auditRow);
      }

      const { auditRow } = await mutateInTx(tx, ctx, {
        entityType: 'user',
        action: 'delete',
        run: async (innerTx) => {
          // sessions FK has ON DELETE CASCADE, but explicit cleanup is
          // kept for order-independence and to make intent clear.
          await deleteSessionsByUserId(innerTx, id);
          const deleted = await deleteUserRepo(innerTx, id);
          if (!deleted) throw notFound(STRINGS.entities.user);

          return {
            entityId: id,
            entityLabel: prior.displayName,
            value: null,
            before: {
              username: prior.username,
              displayName: prior.displayName,
              roles: prior.roles,
              email: prior.email ?? null,
              active: prior.active,
            },
            after: {},
          };
        },
      });
      toDispatch.push(auditRow);
    });

    await dispatchAuditRows(toDispatch);
    // Project reads carry the assigned workers, messages their author
    // (AC-559, AC-833).
    emitProjectChanged();
    emitMessageChanged();
    log.info({ userId: id, actorId }, 'user_deleted');
  }

  async resetPassword(
    id: string,
    newPassword: string,
    actorId: string,
    log: ServiceLogger,
    correlationId?: string | null,
  ) {
    const violation = checkPasswordPolicy(newPassword);
    if (violation) {
      switch (violation.code) {
        case 'too_short':
          throw validationError(STRINGS.password.tooShort);
        case 'too_long':
          throw validationError(STRINGS.password.tooLong);
        case 'blocklist':
          throw validationError(STRINGS.password.tooCommon);
      }
    }

    // Hash before the transaction (CPU-bound, no DB needed)
    const newHash = await hashPassword(newPassword);

    // Password reset is audited on the `user` entity with action
    // `password-reset`. The audit row does NOT carry the new hash —
    // same reason as create: audit must not leak credentials.
    await mutate(
      this.db,
      { actorKind: 'user', actorId, correlationId: correlationId ?? null },
      {
        entityType: 'user',
        action: 'password-reset',
        run: async (tx) => {
          const prior = await findById(tx, id);
          if (!prior) throw notFound(STRINGS.entities.user);
          await changePasswordRepo(tx, id, newHash, actorId);
          await deleteSessionsByUserId(tx, id);
          await deletePushSubscriptionsByUserId(tx, id); // AC-678
          return {
            entityId: id,
            entityLabel: prior.displayName,
            value: null,
            before: {},
            after: {},
          };
        },
      },
    );

    log.info({ userId: id, actorId }, 'password_reset');
  }
}
