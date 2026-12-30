/**
 * One-line German description of an audit row derived from `(action,
 * payload)`. Pure function — no React, no i18n runtime.
 *
 * See ui/workflow-views.md §8.4.1 and ui/management.md §8.13 for the
 * UX target:
 *   - "Status geändert: Geplant → In Arbeit" for forward transitions
 *   - "Termine aktualisiert" for date updates
 *   - "Mitarbeiter zugewiesen: Jan Nowak" when workers are added, etc.
 *
 * Falls back to the action label from `auditActionLabels.ts` when no
 * richer derivation applies — the config-layer mapping remains the
 * single source of truth for the German copy.
 */

import { STATE_CONFIG_MAP, type WorkflowState } from '@/config/stateConfig';
import { labelForAuditAction } from '@/config/auditActionLabels';
import { STRINGS } from '@/config/strings';
import { isPayloadDiff } from './audit';
import type { AuditEntityType, AuditEntry } from './audit';

/**
 * Shape guard for the transition payload written by the server's
 * `mutate()` helper: `{ before: { status }, after: { status } }`. A
 * defensively narrow check — anything that doesn't match falls back
 * to the generic action label.
 */
function extractTransitionStates(
  payload: unknown,
): { from: WorkflowState; to: WorkflowState } | null {
  if (!isPayloadDiff(payload)) return null;
  const before = payload.before;
  const after = payload.after;
  const fromRaw = before?.status;
  const toRaw = after?.status;
  if (typeof fromRaw !== 'string' || typeof toRaw !== 'string') return null;
  if (!(fromRaw in STATE_CONFIG_MAP)) return null;
  if (!(toRaw in STATE_CONFIG_MAP)) return null;
  return { from: fromRaw as WorkflowState, to: toRaw as WorkflowState };
}

/**
 * Return a localized state label for a raw workflow-state key.
 * Typed so a caller who already narrowed to `WorkflowState` skips the
 * fallback branch.
 */
function stateLabel(state: WorkflowState): string {
  return STATE_CONFIG_MAP[state].label;
}

/**
 * Extract the `displayName` a project_worker audit payload writes into
 * its single side. The server includes the worker's display name in the
 * assignment audit row so the activity feed can render
 * "Mitarbeiter zugewiesen: Jan Nowak" without a second round-trip. The
 * extractor checks `after` first (create) then `before` (delete) and
 * returns null when neither side carries a string `displayName`.
 */
function extractWorkerDisplayName(payload: unknown): string | null {
  if (!isPayloadDiff(payload)) return null;
  const afterName = payload.after?.displayName;
  if (typeof afterName === 'string' && afterName.length > 0) return afterName;
  const beforeName = payload.before?.displayName;
  if (typeof beforeName === 'string' && beforeName.length > 0) return beforeName;
  return null;
}

/** The name in a recorded invoice recipient (data-model.md §5.15). */
function recipientName(recipient: unknown): string | null {
  const name = (recipient as { name?: unknown } | null | undefined)?.name;
  return typeof name === 'string' && name.length > 0 ? name : null;
}

/**
 * An invoice `update` is always a draft's: issuing and cancelling are actions
 * of their own. The recipient is named only when nothing else was recorded, as
 * when a customer edit corrects the draft (AC-543); a save in the draft form
 * records its lines too.
 */
function describeDraftUpdate(payload: unknown): string {
  const diff = isPayloadDiff(payload) ? payload : {};
  if (Object.keys(diff.after ?? {}).join() !== 'recipient') {
    return `Rechnungsentwurf: ${labelForAuditAction('update')}`;
  }
  const from = recipientName(diff.before?.recipient);
  const to = recipientName(diff.after?.recipient);
  const names = from && to && from !== to ? `: ${from} → ${to}` : '';
  return `Rechnungsentwurf: Empfänger geändert${names}`;
}

/**
 * Detect whether an `update` payload on a project touched the planned
 * dates (plannedStart / plannedEnd). Either side of the diff having the
 * key is sufficient — an update that sets `plannedEnd` from null to a
 * value only places the key on `after`.
 */
function touchesPlannedDates(payload: unknown): boolean {
  if (!isPayloadDiff(payload)) return false;
  const keys = new Set<string>();
  if (payload.before) for (const k of Object.keys(payload.before)) keys.add(k);
  if (payload.after) for (const k of Object.keys(payload.after)) keys.add(k);
  return keys.has('plannedStart') || keys.has('plannedEnd');
}

/** The names a project `update` records when its customer changes (data-model.md §5.10). */
function extractCustomerChange(payload: unknown): { from: string; to: string } | null {
  if (!isPayloadDiff(payload)) return null;
  const from = payload.before?.customerName;
  const to = payload.after?.customerName;
  return typeof from === 'string' && typeof to === 'string' ? { from, to } : null;
}

/**
 * Produce the one-line description. Recognizes a small set of
 * enriched shapes; otherwise delegates to `labelForAuditAction` so
 * the UI surface stays stable even for actions the client has not
 * specifically learned yet.
 *
 * The recognized shapes mirror the exemplars in ui/workflow-views.md
 * §8.4.1:
 *   - "Status geändert: Geplant → In Arbeit" — project transition
 *   - "Termine aktualisiert"                 — project update w/ dates
 *   - "Kunde geändert: Alt GmbH → Neu GmbH"  — project update w/ customer
 *   - "Mitarbeiter zugewiesen: Jan Nowak"    — project_worker create
 *   - "Zuweisung aufgehoben: Jan Nowak"      — project_worker delete
 *   - "Archiviert"                           — project archive
 *   - "Rechnungsentwurf: Empfänger geändert: Alt GmbH → Neu GmbH" — invoice update
 */
export function describeAuditRow(args: {
  action: string;
  payload: unknown;
  entityType: AuditEntityType;
}): string {
  const { action, payload, entityType } = args;

  // Forward / backward transition — the two most visible actions in
  // the project-detail feed; worth a "from → to" rendering.
  if (action === 'transition:forward' || action === 'transition:backward') {
    const states = extractTransitionStates(payload);
    if (states) {
      return `Status geändert: ${stateLabel(states.from)} → ${stateLabel(states.to)}`;
    }
  }

  // Project update whose diff references the planned-date fields. This
  // is keyed on the presence of either `plannedStart` or `plannedEnd`
  // in the diff — not on the entity being a project in isolation, since
  // a notes-only update on a project should NOT render as "Termine
  // aktualisiert".
  if (entityType === 'project' && action === 'update' && touchesPlannedDates(payload)) {
    return 'Termine aktualisiert';
  }

  if (entityType === 'project' && action === 'update') {
    const customers = extractCustomerChange(payload);
    if (customers) return `Kunde geändert: ${customers.from} → ${customers.to}`;
  }

  // Project-worker assignment and unassignment. The payload carries the
  // assigned user's displayName when the server has it (see
  // ProjectCrudService worker-assignment audit rows); the generic fallback
  // keeps the string parseable when the payload carries no name.
  if (entityType === 'project_worker') {
    const name = extractWorkerDisplayName(payload);
    if (action === 'create') {
      return name ? `Mitarbeiter zugewiesen: ${name}` : 'Mitarbeiter zugewiesen';
    }
    if (action === 'delete') {
      return name ? `Zuweisung aufgehoben: ${name}` : 'Zuweisung aufgehoben';
    }
  }

  if (entityType === 'invoice' && action === 'update') return describeDraftUpdate(payload);

  // Soft-delete on project ships as the `archive` action (ADR-0017 —
  // non-destructive, recoverable). The label mapping in
  // auditActionLabels.ts already carries the German `"Archiviert"` so
  // the generic fallback below handles this cleanly — we rely on that
  // here instead of duplicating the label.

  // Generic fallback — the action label alone, localized via the
  // config-layer mapping. Unknown actions surface their raw string (see
  // `labelForAuditAction` docstring).
  return labelForAuditAction(action);
}

/** German name of each entity type, as every activity surface shows it. */
export const AUDIT_ENTITY_TYPE_LABELS: Record<AuditEntityType, string> = {
  project: STRINGS.audit.entityProject,
  customer: STRINGS.audit.entityCustomer,
  user: STRINGS.audit.entityUser,
  project_worker: STRINGS.audit.entityProjectWorker,
  project_message: STRINGS.audit.entityProjectMessage,
  attachment: STRINGS.audit.entityAttachment,
  invoice: STRINGS.audit.entityInvoice,
  company_profile: STRINGS.audit.entityCompanyProfile,
  data_export: STRINGS.audit.entityDataExport,
};

/**
 * What a one-line entry is about (AC-641): its project or, without one, the
 * entity's type and recorded name. A job's recorded name repeats its outcome,
 * which the description already gives.
 */
export function describeAuditSubject(entry: AuditEntry): string {
  if (entry.ancestorEntityLabel) return entry.ancestorEntityLabel;
  const type = AUDIT_ENTITY_TYPE_LABELS[entry.entityType];
  if (!entry.entityLabel || entry.entityType === 'data_export') return type;
  return `${type} ${entry.entityLabel}`;
}

/**
 * The description on a line without the entity type: it names an invoice or
 * attachment itself, so that a new draft does not read like a new project
 * (AC-641). An assignment's description always does.
 */
export function describeAuditChange(entry: AuditEntry): string {
  const description = describeAuditRow(entry);
  const type = AUDIT_ENTITY_TYPE_LABELS[entry.entityType];
  const named = entry.entityType !== 'invoice' && entry.entityType !== 'attachment';
  return named || description.startsWith(type) ? description : `${type}: ${description}`;
}
