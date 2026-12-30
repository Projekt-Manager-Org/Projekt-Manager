/**
 * Notification publisher — ADR-0023, verification.md §15.24.
 *
 * Consumes two input streams: audit-log commits (via
 * `audit-publisher.onAuditCommitted`) and system bus events (via
 * `publishSystemEvent` — `backup.failed`, `disk.threshold_reached`).
 * For each event: reads the enabled-rule set AT dispatch time
 * (AC-644), applies stateFilter, resolves a deduplicated recipient
 * union (AC-192), marks the project unread for them (AC-927), drops muted
 * users from the push attempt (AC-195), and fans out a
 * `DispatchObservation` per trigger.
 *
 * A failed push is logged and does not stop the others (AC-647). Pushes are
 * sent in the background: a slow push service must not hold up the change.
 * Recipient-resolution helpers live in `notificationRecipientResolver.ts`;
 * this file is the orchestrator (bus wiring + dispatch flow).
 */

import type { Database } from '../db/connection.js';
import { listEnabledRulesForEventClass } from '../repositories/notificationRule.js';
import { insertUnreadMarks } from '../repositories/projectUnread.js';
import { findPushTargetsByUserIds } from '../repositories/pushSubscription.js';
import {
  eventClassForAudit,
  type NotificationEventClass,
} from '../../config/notificationEvents.js';
import { onAuditCommitted, type AuditLogRow } from './audit-publisher.js';
import {
  deliverToDevices,
  type PushDispatcher,
  type PushPayload,
  type PushSubscriptionTarget,
} from './PushDispatcher.js';
import {
  extractAfterStatus,
  extractProjectId,
  filterUnmutedUserIds,
  resolveRecipients,
  ruleMatches,
} from './notificationRecipientResolver.js';
import { composePushPayload } from './pushPayloadComposer.js';
import { formatErrorChain } from '../format-error-chain.js';
import { emitUnreadChanged } from '../sse/emitters.js';

/**
 * Structured logger used for operational events. Mirrors the pino-style
 * object-first signature Fastify's built-in logger exposes.
 */
export interface PublisherLogger {
  warn(payload: object, msg: string): void;
  error(payload: object, msg: string): void;
}

let logger: PublisherLogger | null = null;

/**
 * Wire the operational logger; `buildApp` does, before it registers the
 * publisher.
 */
export function setNotificationPublisherLogger(l: PublisherLogger): void {
  logger = l;
}

/**
 * Snapshot of a dispatched event. Tests subscribe via `onEventDispatched`
 * and partition observations by `auditEntryId` (or by the synthetic
 * system-event id for non-audit events).
 */
export interface DispatchObservation {
  /** `audit_log.id` for mutation events, or a synthetic id for system events. */
  auditEntryId: string;
  /** Rule ids that matched and contributed recipients. */
  ruleMatches: string[];
  /** Deduplicated live-user ids the event targets. */
  recipients: string[];
  /** Subset of `recipients` for whom a push attempt was made. */
  pushAttemptedUserIds: string[];
}

export type DispatchObservationHandler = (entry: DispatchObservation) => void | Promise<void>;

const observationHandlers = new Set<DispatchObservationHandler>();

/**
 * Register a dispatch-observation handler. Returns an unsubscribe
 * function. Handlers run in registration order; a thrown exception is
 * logged and swallowed so a bad observer does not block dispatch.
 */
export function onEventDispatched(handler: DispatchObservationHandler): () => void {
  observationHandlers.add(handler);
  return () => {
    observationHandlers.delete(handler);
  };
}

/**
 * System-event context — produced by non-mutation bus publishers. No
 * audit row backs it, so `payload` is an arbitrary opaque object. A
 * short-lived synthetic id is coined for observation keying.
 */
export interface SystemEvent {
  eventClass: 'backup.failed' | 'disk.threshold_reached';
  payload?: Record<string, unknown>;
}

// Module-level wiring. Publisher subscribes to the audit bus at start
// and keeps a reference to the shared `Database` + `PushDispatcher`.
let boundDb: Database | null = null;
let boundDispatcher: PushDispatcher | null = null;
let auditUnsubscribe: (() => void) | null = null;

/** Deliveries still running; none rejects. */
const deliveries = new Set<Promise<void>>();

/** Resolves once every push sent so far is answered or given up; a shutdown waits for it. */
export async function whenPushesSent(): Promise<void> {
  await Promise.all(deliveries);
}

/**
 * Attach the publisher to the audit bus and system bus. Idempotent —
 * subsequent calls replace prior bindings so tests can re-wire per
 * run. Must be called once at startup AFTER the audit-publisher logger
 * is wired so handler failures surface.
 */
export function registerNotificationPublisher(opts: {
  db: Database;
  dispatcher: PushDispatcher;
}): void {
  boundDb = opts.db;
  boundDispatcher = opts.dispatcher;

  // Replace any existing audit subscription — idempotent wiring.
  if (auditUnsubscribe) {
    auditUnsubscribe();
    auditUnsubscribe = null;
  }
  auditUnsubscribe = onAuditCommitted(async (rows) => {
    // One event per class and project: a save that changes several assigned
    // workers commits a row for each (data-model.md §5.11).
    const events = new Map<string, { eventClass: NotificationEventClass; auditRow: AuditLogRow }>();
    for (const row of rows) {
      const eventClass = eventClassForAudit({ entityType: row.entityType, action: row.action });
      if (!eventClass) continue; // Not a notification-worthy mutation.
      const key = `${eventClass}:${row.ancestorEntityId}`;
      if (!events.has(key)) events.set(key, { eventClass, auditRow: row });
    }
    for (const event of events.values()) await handleEvent(event);
  });
}

/**
 * Publish a non-mutation system event. Used by backup and disk-threshold
 * paths. Returns once the pushes are on their way.
 */
export async function publishSystemEvent(event: SystemEvent): Promise<void> {
  await handleEvent({
    eventClass: event.eventClass,
    auditRow: null,
    systemPayload: event.payload ?? {},
  });
}

/** Shared dispatch path for both audit-driven and system-bus events. */
async function handleEvent(ctx: {
  eventClass: NotificationEventClass;
  auditRow: AuditLogRow | null;
  systemPayload?: Record<string, unknown>;
}): Promise<void> {
  if (!boundDb || !boundDispatcher) {
    logger?.warn(
      {
        event: 'notification-publisher-not-wired',
        auditEntryId: ctx.auditRow?.id ?? null,
        eventClass: ctx.eventClass,
      },
      'handleEvent called before publisher was bound — skipping dispatch',
    );
    return;
  }

  const { eventClass, auditRow } = ctx;

  // AC-644: read the rule set at dispatch time so a rule toggle that
  // commits before this function reads affects this event, and a rule
  // toggle that commits after does not.
  const rules = await listEnabledRulesForEventClass(boundDb, eventClass);

  // Resolve matching rules (stateFilter semantics).
  const afterStatus = extractAfterStatus(auditRow);
  const matching = rules.filter((rule) => ruleMatches(rule, afterStatus));

  // Resolve recipients per rule and union/dedupe.
  const projectId = extractProjectId(eventClass, auditRow);
  const recipientIds = await resolveRecipients(boundDb, matching, projectId);

  // Drop the acting user, then partition by mute state. Both are
  // delivery-time filters that leave the `recipients` set — and thus
  // activity-feed inclusion — whole:
  //   - Actor exclusion (AC-321, AC-927): being notified of your own action
  //     is noise. System events carry no user actor (actorKind = 'system'),
  //     so nothing is dropped.
  //   - Mute (AC-195): no push for a user who silenced delivery; the unread
  //     mark is set all the same (AC-927).
  const actorUserId = auditRow?.actorKind === 'user' ? auditRow.actorId : null;
  const othersIds = recipientIds.filter((id) => id !== actorUserId);
  if (projectId !== null) await markUnread(boundDb, projectId, othersIds);
  const pushCandidates = await filterUnmutedUserIds(boundDb, othersIds);

  // Compose the user-facing payload once per event (AC-648, AC-649). The
  // service worker reads `title` / `body` / `url`; without these
  // server-rendered strings the SW falls back to a generic notification
  // with an empty body — the iter-8 wiring gap that prompted this fix.
  const rendered = composePushPayload(eventClass, auditRow, ctx.systemPayload ?? null);

  // The devices are read before the change is answered, so who gets the push
  // does not depend on what happens while it is sent.
  const devices = await findPushTargetsByUserIds(boundDb, pushCandidates);
  const delivery = deliver(boundDb, boundDispatcher, devices, {
    ...rendered,
    eventClass,
    auditEntryId: auditRow?.id ?? null,
  }).finally(() => deliveries.delete(delivery));
  deliveries.add(delivery);

  const observation: DispatchObservation = {
    auditEntryId: auditRow?.id ?? `system:${eventClass}:${Date.now()}`,
    ruleMatches: matching.map((r) => r.id),
    recipients: recipientIds,
    pushAttemptedUserIds: pushCandidates,
  };

  // Observation fan-out. Failures are contained — a broken observer
  // must not break dispatch.
  for (const handler of [...observationHandlers]) {
    try {
      await handler(observation);
    } catch (err) {
      const message = formatErrorChain(err);
      logger?.error(
        { event: 'notification-publisher-observer-error', error: message },
        'Observation handler threw — swallowed to protect dispatch',
      );
    }
  }
}

/** Never rejects: the project or a user may be gone by now, and the pushes still go out. */
async function markUnread(db: Database, projectId: string, userIds: string[]): Promise<void> {
  if (userIds.length === 0) return;
  try {
    await insertUnreadMarks(db, projectId, userIds);
    emitUnreadChanged();
  } catch (err) {
    logger?.error(
      { event: 'unread-mark-failed', projectId, error: formatErrorChain(err) },
      'unread-mark-failed',
    );
  }
}

/** Send one event's pushes and log the failed ones. Never rejects: nothing awaits its result. */
async function deliver(
  db: Database,
  dispatcher: PushDispatcher,
  devices: readonly PushSubscriptionTarget[],
  payload: PushPayload,
): Promise<void> {
  const { eventClass } = payload;
  try {
    // `gone` is routine: the device unsubscribed, and its row is pruned.
    for (const result of await deliverToDevices(db, dispatcher, devices, payload)) {
      if (result.status !== 'error') continue;
      logger?.error(
        {
          event: 'push-failed',
          eventClass,
          subscriptionId: result.subscriptionId,
          error: result.error,
        },
        'push-failed',
      );
    }
  } catch (err) {
    logger?.error(
      { event: 'push-prune-failed', eventClass, error: formatErrorChain(err) },
      'push-prune-failed',
    );
  }
}

/**
 * Test-only reset — clear observation handlers, drop the audit-bus
 * subscription, and null out bound references so the next
 * `registerNotificationPublisher()` wires onto clean state. Invoked by
 * `stopApp()` in the integration harness (src/test/api-helpers.ts);
 * production has no reason to call this.
 */
export function __resetForTests(): void {
  observationHandlers.clear();
  if (auditUnsubscribe) {
    auditUnsubscribe();
    auditUnsubscribe = null;
  }
  boundDb = null;
  boundDispatcher = null;
  logger = null;
}
