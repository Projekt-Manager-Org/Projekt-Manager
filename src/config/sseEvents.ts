/**
 * Catalog of realtime invalidation event names — the wire vocabulary
 * shared between the server bus (`src/server/sse/`) and the browser
 * subscriber (`src/sse/`). Each constant is the literal string that
 * lands on the SSE `event:` line; tests pin the wire format against
 * the same constants so a typo at any emit or subscribe site fails
 * compilation rather than silently dropping invalidation.
 *
 * Design: ADR-0025. The frames carry no data (AC-680).
 */

/**
 * The server's sign of life, not an invalidation and so not in `SSE_EVENT_NAMES`.
 * An event and not a comment line, which the browser would keep from the page.
 */
export const HEARTBEAT = 'heartbeat' as const;

export const STORAGE_USAGE_CHANGED = 'storage_usage_changed' as const;

/**
 * Fired post-commit from every attachment mutation that changes a
 * project's attachment list (ADR-0025). Invalidates
 * the per-project `attachmentStore` caches (the gallery / binary list
 * and the Papierkorb) so the always-open observer's view refreshes
 * cross-session. Invalidation-only like the rest of the catalog.
 */
export const ATTACHMENT_CHANGED = 'attachment_changed' as const;

/**
 * Fired post-commit on a new project message, and when an author is renamed
 * or deleted: the list shows their current name (AC-833).
 */
export const MESSAGE_CHANGED = 'message_changed' as const;

export const PROJECT_CHANGED = 'project_changed' as const;

/** Fired when a user's unread marks changed: an event added some, or viewing a project ended one. */
export const UNREAD_CHANGED = 'unread_changed' as const;

export const INVOICE_CHANGED = 'invoice_changed' as const;

export const AUDIT_CHANGED = 'audit_changed' as const;

/**
 * Fired when a data-exchange job (the full-account export) changes state or
 * advances progress (ADR-0024 § Full-account export). Invalidation-only like
 * the rest of the catalog: the client refetches the job status from its REST
 * endpoint on receipt.
 */
export const DATA_EXCHANGE_JOB_CHANGED = 'data_exchange_job_changed' as const;

/**
 * The runtime list of every event name in the catalog — the single
 * source of truth for both the `SseEventName` union (derived below) and
 * the subscribe-side coverage guard (`sseSubscriberCoverage.test.ts`),
 * which asserts every member has ≥1 client subscriber so a new event
 * cannot ship emit-only
 * (the gallery-gap failure mode, #237). Adding a constant above without
 * adding it here is a compile error at every `SseEventName` use site.
 */
export const SSE_EVENT_NAMES = [
  STORAGE_USAGE_CHANGED,
  ATTACHMENT_CHANGED,
  MESSAGE_CHANGED,
  PROJECT_CHANGED,
  UNREAD_CHANGED,
  INVOICE_CHANGED,
  AUDIT_CHANGED,
  DATA_EXCHANGE_JOB_CHANGED,
] as const;

export type SseEventName = (typeof SSE_EVENT_NAMES)[number];
