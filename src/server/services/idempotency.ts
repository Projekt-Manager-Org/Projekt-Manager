/**
 * Idempotency comparators and orchestrator for client-supplied create IDs.
 *
 * When a client POSTs a create with its own UUID, a retry after a lost
 * response can land on a row that already exists. We replay the create
 * (return the stored row with 201) iff the user-supplied fields match the
 * stored row exactly. A mismatch means the same id was used for a different
 * logical request — an error the client must reconcile.
 *
 * Audit fields (createdAt, updatedAt, createdBy, updatedBy) are excluded
 * from comparison: they are server-controlled.
 */

import { isDeepStrictEqual } from 'node:util';
import type { WorkflowState } from '../../config/stateConfig.js';
import { formatDateOnly } from '../../domain/dateFormat.js';
import type {
  InvoiceDeduction,
  InvoiceDeductionInput,
  InvoiceLine,
  InvoiceRecipientSnapshot,
  InvoiceType,
  TaxMode,
} from '../../domain/invoice.js';
import type { NotificationRecipientSpec } from '../../domain/notifications.js';
import { extractSqlState, extractPgConstraint, idempotencyConflict } from '../errors.js';

export interface CustomerIncoming {
  name: string;
  phone?: string | null;
  email?: string | null;
  address?: { street: string; zip: string; city: string } | null;
  ustId?: string | null;
  notes?: string | null;
}

export interface CustomerStored {
  name: string;
  phone: string | null;
  email: string | null;
  address: { street: string; zip: string; city: string } | null;
  ustId: string | null;
  notes: string | null;
}

function normalizeAddress(
  addr: { street: string; zip: string; city: string } | null | undefined,
): { street: string; zip: string; city: string } | null {
  if (!addr) return null;
  return { street: addr.street, zip: addr.zip, city: addr.city };
}

export function customerMatches(incoming: CustomerIncoming, stored: CustomerStored): boolean {
  if (incoming.name !== stored.name) return false;
  if ((incoming.phone ?? null) !== stored.phone) return false;
  if ((incoming.email ?? null) !== stored.email) return false;
  if ((incoming.notes ?? null) !== stored.notes) return false;
  // `ustId` participates in idempotent-replay comparison.
  if ((incoming.ustId ?? null) !== stored.ustId) return false;

  const incAddr = normalizeAddress(incoming.address ?? null);
  const storedAddr = normalizeAddress(stored.address);
  if (incAddr === null && storedAddr === null) return true;
  if (incAddr === null || storedAddr === null) return false;
  return (
    incAddr.street === storedAddr.street &&
    incAddr.zip === storedAddr.zip &&
    incAddr.city === storedAddr.city
  );
}

export interface ProjectIncoming {
  number: string;
  title: string;
  customerId: string;
  status: WorkflowState;
  siteAddress?: { street: string; zip: string; city: string } | null;
  plannedStart?: string | null;
  plannedEnd?: string | null;
  assignedWorkerIds?: string[];
  estimatedValue?: number | null;
  notes?: string | null;
}

export interface ProjectStored {
  number: string;
  title: string;
  customerId: string;
  status: string;
  siteAddress: { street: string; zip: string; city: string } | null;
  plannedStart: Date | null;
  plannedEnd: Date | null;
  assignedWorkerIds: string[];
  estimatedValue: string | null;
  notes: string | null;
}

function dateToIsoDay(d: Date | null): string | null {
  return d ? formatDateOnly(d) : null;
}

function sortedUnique(ids: string[]): string[] {
  return [...new Set(ids)].sort();
}

/**
 * Compare two monetary values. Incoming is a JS number (`1234.5`), stored is
 * the Postgres numeric(12,2) text representation (`'1234.50'`). Round the
 * incoming value to 2 decimal places before compare — otherwise a first
 * POST with `1234.567` persists as `1234.57`, and a retry with the exact
 * same `1234.567` would read back `1234.57` and spuriously 409.
 * null/undefined on either side means "no value".
 */
function estimatedValueEq(incoming: number | null | undefined, stored: string | null): boolean {
  const inc = incoming == null ? null : Math.round(incoming * 100) / 100;
  const sto = stored == null ? null : Number.parseFloat(stored);
  if (inc === null && sto === null) return true;
  if (inc === null || sto === null) return false;
  return inc === sto;
}

export function projectMatches(incoming: ProjectIncoming, stored: ProjectStored): boolean {
  if (incoming.number !== stored.number) return false;
  if (incoming.title !== stored.title) return false;
  if (incoming.customerId !== stored.customerId) return false;
  if (incoming.status !== stored.status) return false;

  // Component-wise comparison on the nested triple — same rule as
  // `customers.address` in `customerMatches` above. Null vs populated
  // counts as a divergence (mirrors the customer-side rule; the project
  // triple compares the same way).
  const incSite = normalizeAddress(incoming.siteAddress ?? null);
  const storedSite = normalizeAddress(stored.siteAddress);
  if (incSite === null && storedSite !== null) return false;
  if (incSite !== null && storedSite === null) return false;
  if (incSite !== null && storedSite !== null) {
    if (
      incSite.street !== storedSite.street ||
      incSite.zip !== storedSite.zip ||
      incSite.city !== storedSite.city
    ) {
      return false;
    }
  }

  const incStart = incoming.plannedStart ?? null;
  const storedStart = dateToIsoDay(stored.plannedStart);
  if (incStart !== storedStart) return false;

  const incEnd = incoming.plannedEnd ?? null;
  const storedEnd = dateToIsoDay(stored.plannedEnd);
  if (incEnd !== storedEnd) return false;

  const incWorkers = sortedUnique(incoming.assignedWorkerIds ?? []);
  const storedWorkers = sortedUnique(stored.assignedWorkerIds);
  if (incWorkers.length !== storedWorkers.length) return false;
  for (let i = 0; i < incWorkers.length; i++) {
    if (incWorkers[i] !== storedWorkers[i]) return false;
  }

  if (!estimatedValueEq(incoming.estimatedValue, stored.estimatedValue)) return false;

  if ((incoming.notes ?? null) !== stored.notes) return false;
  return true;
}

export interface InvoiceDraftIncoming {
  projectId: string;
  /** Derived lines (`lineTotal` included), as the create stores them. */
  lines: InvoiceLine[];
  type: InvoiceType;
  deductions: InvoiceDeductionInput[];
  recipient?: Partial<InvoiceRecipientSnapshot>;
  taxMode?: TaxMode;
  performanceDate: Date | null;
}

export interface InvoiceDraftStored {
  status: string;
  projectId: string;
  lines: unknown;
  type: string;
  deductions: unknown;
  recipient: unknown;
  taxMode: string;
  performanceDate: Date | null;
}

const RECIPIENT_FIELDS = ['name', 'address', 'ustId'] as const;

/**
 * A recipient field, tax mode or deduction the create leaves unset comes from
 * the customer, the company profile or the Abschlagsrechnung, so it is not
 * compared (AC-127).
 */
export function invoiceDraftMatches(
  incoming: InvoiceDraftIncoming,
  stored: InvoiceDraftStored,
): boolean {
  // A create stores a draft; one issued since is no longer what it stored.
  if (stored.status !== 'draft') return false;
  if (incoming.projectId !== stored.projectId) return false;
  if (incoming.type !== stored.type) return false;
  if (!isDeepStrictEqual(incoming.lines, stored.lines)) return false;
  const storedDeductions = stored.deductions as InvoiceDeduction[];
  for (const { invoiceId, cancelled, received } of incoming.deductions) {
    const deduction = storedDeductions.find((d) => d.invoiceId === invoiceId);
    if (deduction?.cancelled !== cancelled || deduction.received !== received) return false;
  }
  const storedRecipient = stored.recipient as InvoiceRecipientSnapshot;
  for (const field of RECIPIENT_FIELDS) {
    const value = incoming.recipient?.[field];
    if (value !== undefined && !isDeepStrictEqual(value, storedRecipient[field])) return false;
  }
  if (incoming.taxMode !== undefined && incoming.taxMode !== stored.taxMode) return false;
  return dateToIsoDay(incoming.performanceDate) === dateToIsoDay(stored.performanceDate);
}

export interface RuleFields {
  eventClass: string;
  stateFilter: string | null;
  recipientSpec: NotificationRecipientSpec;
  enabled: boolean;
}

export function ruleMatches(
  incoming: RuleFields,
  storedRow: Omit<RuleFields, 'recipientSpec'> & { recipientSpec: unknown },
): boolean {
  const stored = {
    ...storedRow,
    recipientSpec: storedRow.recipientSpec as NotificationRecipientSpec,
  };
  return (
    incoming.eventClass === stored.eventClass &&
    incoming.stateFilter === stored.stateFilter &&
    incoming.enabled === stored.enabled &&
    incoming.recipientSpec.includeAssignedWorkers === stored.recipientSpec.includeAssignedWorkers &&
    isDeepStrictEqual(
      sortedUnique(incoming.recipientSpec.roles),
      sortedUnique(stored.recipientSpec.roles),
    ) &&
    isDeepStrictEqual(
      sortedUnique(incoming.recipientSpec.userIds),
      sortedUnique(stored.recipientSpec.userIds),
    )
  );
}

/**
 * Create-or-replay orchestrator for entities that support client-supplied
 * IDs (projects, customers, invoice drafts, notification rules). Pattern:
 *
 *   1. Pre-SELECT by id. If the row exists, replay (or conflict on mismatch).
 *   2. Otherwise INSERT. On success, done.
 *   3. On 23505, disambiguate: if the constraint is the id's PK (or the driver
 *      omitted it), re-read the id and replay. Otherwise defer to the caller
 *      to map the other unique constraint to an entity-specific conflict.
 *
 * `replayFromRow` returns `null` on mismatch so the helper can throw
 * `idempotencyConflict()`. This lets callers collapse match-check and
 * hydration into one pass (projects, for instance, fetch workers exactly
 * once on the replay path).
 */
export async function createIdempotent<T, Row>(opts: {
  preSelectRow: () => Promise<Row | null>;
  replayFromRow: (row: Row) => Promise<T | null>;
  insert: () => Promise<T>;
  isIdRaceConstraint: (constraint: string | null) => boolean;
  onNonIdRaceConstraint: (err: unknown, constraint: string | null) => never;
}): Promise<T> {
  const tryReplay = async (row: Row): Promise<T> => {
    const replay = await opts.replayFromRow(row);
    if (replay === null) throw idempotencyConflict();
    return replay;
  };

  const existing = await opts.preSelectRow();
  if (existing) return tryReplay(existing);

  try {
    return await opts.insert();
  } catch (err) {
    if (extractSqlState(err) !== '23505') throw err;
    const constraint = extractPgConstraint(err);
    if (!opts.isIdRaceConstraint(constraint)) opts.onNonIdRaceConstraint(err, constraint);

    const raced = await opts.preSelectRow();
    if (raced) return tryReplay(raced);

    // Re-read found nothing — the driver omitted `constraint` and the
    // 23505 was on some other unique key after all. Caller maps it.
    opts.onNonIdRaceConstraint(err, constraint);
  }
}
