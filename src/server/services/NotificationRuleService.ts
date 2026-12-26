/**
 * Notification rule service — admin CRUD (ADR-0023, data-model.md §5.11).
 *
 * Rule mutations do NOT route through `mutate()` (ADR-0023 §Decision:
 * rule changes are administrative config, not audited domain events).
 * Rule reads are unscoped: admin-only surface, so the ADR-0019 predicate
 * pattern is not applied here (permission gate is the only bar).
 *
 * Validation lives next door in `notificationRuleValidator.ts`.
 */

import type { Database } from '../db/connection.js';
import {
  deleteRule as deleteRuleRepo,
  findRuleById,
  insertRule,
  listRules as listRulesRepo,
  toRuleResponse,
  updateRule as updateRuleRepo,
  type NotificationRuleResponse,
} from '../repositories/notificationRule.js';
import { STRINGS } from '../../config/strings.js';
import { notFound } from '../errors.js';
import { validateRuleInput, type RuleInput } from './notificationRuleValidator.js';
import { DB_CONSTRAINTS } from '../db/constraints.js';
import { createIdempotent, ruleMatches } from './idempotency.js';

export type { RuleInput } from './notificationRuleValidator.js';

export class NotificationRuleService {
  constructor(private db: Database) {}

  async list(): Promise<{ data: NotificationRuleResponse[]; total: number }> {
    const data = await listRulesRepo(this.db);
    return { data, total: data.length };
  }

  async get(id: string): Promise<NotificationRuleResponse> {
    const row = await findRuleById(this.db, id);
    if (!row) throw notFound(STRINGS.entities.notificationRule);
    return toRuleResponse(row);
  }

  async create(input: RuleInput, actorId: string, id?: string): Promise<NotificationRuleResponse> {
    const validated = await validateRuleInput(this.db, input);
    const fields = {
      eventClass: validated.eventClass,
      stateFilter: validated.stateFilter ?? null,
      recipientSpec: validated.recipientSpec,
      enabled: validated.enabled ?? true,
    };
    const insert = async (ruleId?: string) =>
      toRuleResponse(
        await insertRule(this.db, {
          id: ruleId,
          ...fields,
          createdBy: actorId,
          updatedBy: actorId,
        }),
      );
    if (id === undefined) return insert();
    // A retry after a lost response replays the stored rule (AC-811, AC-127).
    return createIdempotent({
      preSelectRow: () => findRuleById(this.db, id),
      replayFromRow: async (row) => (ruleMatches(fields, row) ? toRuleResponse(row) : null),
      insert: () => insert(id),
      isIdRaceConstraint: (c) => c === DB_CONSTRAINTS.notificationRule.pkey || c === null,
      // Rules have no other unique key.
      onNonIdRaceConstraint: (err) => {
        throw err;
      },
    });
  }

  async update(id: string, input: RuleInput, actorId: string): Promise<NotificationRuleResponse> {
    // Read-then-write inside a transaction so the merge is consistent
    // and validation sees the committed prior state.
    return this.db.transaction(async (tx) => {
      const prior = await findRuleById(tx, id);
      if (!prior) throw notFound(STRINGS.entities.notificationRule);

      // Merge the patch onto the prior row for validation — the merged
      // view must satisfy cross-field invariants (stateFilter only on
      // transition classes).
      const merged: RuleInput = {
        eventClass: input.eventClass ?? prior.eventClass,
        stateFilter: 'stateFilter' in input ? input.stateFilter : prior.stateFilter,
        recipientSpec: input.recipientSpec ?? prior.recipientSpec,
        enabled: input.enabled ?? prior.enabled,
      };
      const validated = await validateRuleInput(
        tx,
        merged,
        toRuleResponse(prior).recipientSpec.userIds,
      );

      const updated = await updateRuleRepo(tx, id, actorId, {
        eventClass: validated.eventClass,
        stateFilter: 'stateFilter' in input ? (validated.stateFilter ?? null) : undefined,
        recipientSpec: validated.recipientSpec,
        enabled: validated.enabled,
      });
      if (!updated) throw notFound(STRINGS.entities.notificationRule);

      return toRuleResponse(updated);
    });
  }

  async remove(id: string): Promise<void> {
    const prior = await findRuleById(this.db, id);
    if (!prior) throw notFound(STRINGS.entities.notificationRule);
    const deleted = await deleteRuleRepo(this.db, id);
    if (!deleted) throw notFound(STRINGS.entities.notificationRule);
  }
}
