/**
 * Invoice repository — reads + write primitives.
 *
 * Reads accept `Database | TransactionalDatabase`. Writes accept
 * `MutatingDatabase` (the handle `mutate()` mints) so a caller bypassing
 * the service-layer `mutate()` helper fails at tsc — ADR-0021's primary
 * build-time seam. The service layer captures
 * `payload.before` / `payload.after` and feeds it to `mutate()`; the
 * repo functions own the raw Drizzle calls and return the row(s) the
 * service needs for the audit payload (ADR-0026 §Audit and realtime).
 *
 * Worker exclusion follows ADR-0019: there is no `project_worker` scope
 * path on invoices, so the worker predicate returns the empty set on
 * the list query and rejects the `getInvoice` path before the row read
 * — defense in depth against the route-layer permission gate (AC-576).
 */

import { eq, and, or, desc, asc, inArray, count, sql, type SQL } from 'drizzle-orm';
import type {
  Database,
  MutatingDatabase,
  TransactionalDatabase,
  TxHandle,
} from '../db/connection.js';
import { invoices, projects } from '../db/schema.js';
import type { AuthUser } from '../middleware/auth.js';
import { isUnscoped, OUT_OF_SCOPE, type ScopedReadResult } from './scope.js';
import {
  formatInvoiceNumber,
  INVOICE_SEQUENCE_KINDS,
  type Invoice,
  type InvoiceLine,
  type InvoiceDeduction,
  type InvoiceIssuerSnapshot,
  type InvoiceRecipientSnapshot,
  type InvoiceTotals,
  type InvoiceStatus,
  type InvoiceProfile,
  type InvoiceType,
  type TaxMode,
  type InvoiceSequenceKind,
} from '../../domain/invoice.js';

export type InvoiceRow = typeof invoices.$inferSelect;

/** Escape LIKE-pattern metacharacters so user input is treated literally. */
function escapeLike(value: string): string {
  return value.replace(/[%_\\]/g, '\\$&');
}

/** ISO 8601 date string for a JS `Date` or null (yyyy-mm-dd; UTC anchor). */
function dateToIso(value: Date | null | undefined): string | null {
  if (!value) return null;
  const y = value.getUTCFullYear();
  const m = String(value.getUTCMonth() + 1).padStart(2, '0');
  const d = String(value.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Convert a raw `invoices` row to the API-facing `Invoice` shape. JSONB
 * columns round-trip through `unknown` from Drizzle — the column-level
 * TypeScript types in `schema.ts` use `$type<>()` on a handful of
 * columns but not on the invoice snapshots, so we cast through the
 * documented shape here. Casts are localised to this projection
 * function (the entrypoint for "raw row → wire shape"). `projectArchived`
 * comes from the parent project row; a successful mutation response passes
 * false, as only an active project's invoices change (AC-826).
 */
export function toInvoiceResponse(row: InvoiceRow, projectArchived: boolean): Invoice {
  return {
    id: row.id,
    number: row.number,
    status: row.status as InvoiceStatus,
    type: row.type as InvoiceType,
    projectId: row.projectId,
    cancellationOf: row.cancellationOf,
    issuer: row.issuer as InvoiceIssuerSnapshot,
    recipient: row.recipient as InvoiceRecipientSnapshot,
    lines: row.lines as InvoiceLine[],
    deductions: row.deductions as InvoiceDeduction[],
    taxMode: row.taxMode as TaxMode,
    profile: row.profile as InvoiceProfile,
    totals: row.totals as InvoiceTotals,
    issueDate: dateToIso(row.issueDate),
    performanceDate: dateToIso(row.performanceDate),
    cancellationReason: row.cancellationReason,
    renderedPdfBinaryDescriptorId: row.renderedPdfBinaryDescriptorId,
    projectArchived,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    createdBy: row.createdBy,
    updatedBy: row.updatedBy,
  };
}

/** Read projection: the invoice row plus its project's archive state. */
const invoiceWithArchiveState = { invoice: invoices, projectArchived: projects.deleted };

export interface ListInvoicesOpts {
  offset?: number;
  limit?: number;
  status?: InvoiceStatus;
  year?: number;
  projectId?: string;
  customerId?: string;
  /** Default `true` — when false, hide `status = 'cancelled'` originals. */
  includeCancelled?: boolean;
  search?: string;
}

/**
 * List invoices visible to the caller. Worker callers always see the
 * empty set — the scope predicate has no
 * `project_worker` path on the invoice row, so the worker branch
 * short-circuits before issuing the SELECT.
 *
 * Ordering: `issueDate DESC, createdAt DESC, id` (ui/invoices.md §8.16.1). Drafts
 * have null `issueDate` and sort by `createdAt DESC` via NULLS LAST.
 *
 * Search matches `number` and the snapshotted `recipient.name` (JSONB
 * extraction).
 */
export async function listInvoices(
  db: Database,
  caller: AuthUser,
  opts: ListInvoicesOpts = {},
): Promise<{ data: Invoice[]; total: number }> {
  // Worker scope: no path to any invoice (ADR-0019). The defense-in-
  // depth predicate returns an empty list regardless of opts.
  if (!isUnscoped(caller)) {
    return { data: [], total: 0 };
  }

  const conditions: SQL[] = [];
  if (opts.status) conditions.push(eq(invoices.status, opts.status));
  if (opts.year !== undefined) {
    // `EXTRACT(YEAR FROM issue_date)` works on the persisted issue date
    // but is null for drafts; the route documents `year` as a filter
    // that only matches issued/cancelled rows, which is what consumers
    // expect when bookkeeping by year.
    conditions.push(sql`EXTRACT(YEAR FROM ${invoices.issueDate}) = ${opts.year}`);
  }
  if (opts.projectId) conditions.push(eq(invoices.projectId, opts.projectId));
  if (opts.includeCancelled === false) {
    // Hide originals only — Stornos are surfaced regardless (they are
    // their own document for the auditor).
    conditions.push(
      sql`NOT (${invoices.status} = 'cancelled' AND ${invoices.cancellationOf} IS NULL)`,
    );
  }
  if (opts.search) {
    const pattern = `%${escapeLike(opts.search)}%`;
    conditions.push(
      sql`(${invoices.number} ILIKE ${pattern}
           OR ${invoices.recipient}->>'name' ILIKE ${pattern})`,
    );
  }

  if (opts.customerId) {
    // Resolve the customer's project ids first so the SELECT has the
    // same shape as the project-scoped path. Single round-trip; the
    // customer surface is bounded.
    const rows = await db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.customerId, opts.customerId));
    const customerProjectIds = rows.map((r) => r.id);
    if (customerProjectIds.length === 0) {
      return { data: [], total: 0 };
    }
    conditions.push(inArray(invoices.projectId, customerProjectIds));
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  const orderBy = [
    sql`${invoices.issueDate} DESC NULLS LAST`,
    desc(invoices.createdAt),
    asc(invoices.id),
  ];

  const baseQuery = whereClause
    ? db
        .select(invoiceWithArchiveState)
        .from(invoices)
        .innerJoin(projects, eq(invoices.projectId, projects.id))
        .where(whereClause)
        .orderBy(...orderBy)
    : db
        .select(invoiceWithArchiveState)
        .from(invoices)
        .innerJoin(projects, eq(invoices.projectId, projects.id))
        .orderBy(...orderBy);
  const paginated =
    opts.limit !== undefined ? baseQuery.limit(opts.limit).offset(opts.offset ?? 0) : baseQuery;
  const countQuery = whereClause
    ? db.select({ value: count() }).from(invoices).where(whereClause)
    : db.select({ value: count() }).from(invoices);

  const [rows, countResult] = await Promise.all([paginated, countQuery]);
  return {
    data: rows.map((r) => toInvoiceResponse(r.invoice, r.projectArchived)),
    total: countResult[0]?.value ?? 0,
  };
}

/**
 * Distinct calendar years that appear in `issueDate` across the
 * caller-visible invoices. Drafts (null `issueDate`) are excluded by
 * the WHERE clause. Drives the year filter dropdown on `/rechnungen`
 * (ui/invoices.md §8.16.1) — the dropdown MUST be derived independent
 * of the current filter, otherwise picking year=N drops every other
 * year from the dropdown on the very next render.
 *
 * Ordered descending so the most recent year sits at the top of the
 * picker.
 */
export async function listInvoiceYears(db: Database, caller: AuthUser): Promise<number[]> {
  if (!isUnscoped(caller)) return [];
  const rows = await db.execute<{ year: number }>(
    sql`SELECT DISTINCT EXTRACT(YEAR FROM ${invoices.issueDate})::int AS year
        FROM ${invoices}
        WHERE ${invoices.issueDate} IS NOT NULL
        ORDER BY year DESC`,
  );
  return rows.rows.map((r) => r.year);
}

/**
 * Get an invoice by id with the worker-exclusion three-way semantic
 * (`null` / OUT_OF_SCOPE / row). The row existence check runs before
 * the scope check so the three-way semantic surfaces correctly. The
 * route's `invoice:read` gate refuses a worker first (AC-576); this is
 * the backstop.
 */
export async function getInvoice(
  db: Database,
  caller: AuthUser,
  id: string,
): Promise<ScopedReadResult<Invoice>> {
  const rows = await db
    .select(invoiceWithArchiveState)
    .from(invoices)
    .innerJoin(projects, eq(invoices.projectId, projects.id))
    .where(eq(invoices.id, id))
    .limit(1);
  if (rows.length === 0) return null;
  if (!isUnscoped(caller)) return OUT_OF_SCOPE;
  return toInvoiceResponse(rows[0]!.invoice, rows[0]!.projectArchived);
}

/** A raw invoice row with its project's archive state, unscoped; `null` on miss. */
export async function getInvoiceRowById(
  db: Database,
  id: string,
): Promise<{ invoice: InvoiceRow; projectArchived: boolean } | null> {
  const rows = await db
    .select(invoiceWithArchiveState)
    .from(invoices)
    .innerJoin(projects, eq(invoices.projectId, projects.id))
    .where(eq(invoices.id, id))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Fetch and row-lock a raw invoice row inside a transaction. Used by the
 * service layer to read `payload.before` and check `version` (data-model.md
 * §6.4); the lock holds until commit, so no concurrent write lands between
 * the checks and the write. Returns null on miss and when the invoice's
 * project is archived (AC-826); callers map to `NOT_FOUND`.
 */
export async function getInvoiceRowForMutation(
  tx: TxHandle,
  id: string,
): Promise<InvoiceRow | null> {
  const rows = await tx
    .select({ invoice: invoices })
    .from(invoices)
    .innerJoin(projects, eq(invoices.projectId, projects.id))
    .where(and(eq(invoices.id, id), eq(projects.deleted, false)))
    .limit(1)
    .for('update', { of: invoices });
  return rows[0]?.invoice ?? null;
}

/** A project's invoices of `type`, whatever their status, Stornos included; oldest number first. */
export async function getProjectInvoicesOfType(
  db: TransactionalDatabase,
  projectId: string,
  type: InvoiceType,
): Promise<InvoiceRow[]> {
  return db
    .select()
    .from(invoices)
    .where(and(eq(invoices.projectId, projectId), eq(invoices.type, type)))
    .orderBy(asc(invoices.issueDate), asc(invoices.number));
}

/**
 * Hold a project's issued Abschlagsrechnungen as they are until commit: a
 * cancellation of one takes the row for update first, so either it waits for
 * this transaction or this one waits and then reads it cancelled (AC-942).
 */
export async function lockIssuedAbschlaege(tx: TxHandle, projectId: string): Promise<void> {
  await tx
    .select({ id: invoices.id })
    .from(invoices)
    .where(
      and(
        eq(invoices.projectId, projectId),
        eq(invoices.type, 'abschlag'),
        eq(invoices.status, 'issued'),
      ),
    )
    .orderBy(asc(invoices.id))
    .for('share');
}

/**
 * Row-lock every draft on a customer's projects, archived ones included
 * (data-model.md §5.15). A waiter re-evaluates against the row it waited
 * for, so a draft issued or deleted meanwhile drops out and a committed
 * override is seen (AC-546).
 */
export async function getCustomerDraftsForMutation(tx: TxHandle, customerId: string) {
  return tx
    .select({ invoice: invoices, project: projects })
    .from(invoices)
    .innerJoin(projects, eq(invoices.projectId, projects.id))
    .where(and(eq(projects.customerId, customerId), eq(invoices.status, 'draft')))
    .for('update', { of: invoices });
}

/**
 * Count issued + cancelled invoice rows for a given project. Drafts are
 * excluded by construction (AC-532 / AC-504): drafts cascade-delete and
 * have no legal weight. Returns 0 when the project carries no invoices.
 */
export async function countIssuedOrCancelledForProject(
  db: TransactionalDatabase,
  projectId: string,
): Promise<number> {
  const rows = await db
    .select({ value: count() })
    .from(invoices)
    .where(
      and(eq(invoices.projectId, projectId), inArray(invoices.status, ['issued', 'cancelled'])),
    );
  return rows[0]?.value ?? 0;
}

/**
 * Count issued + cancelled invoice rows across a customer's project
 * graph (active + archived). AC-532: drives the customer-delete reject
 * decision.
 */
export async function countIssuedOrCancelledForCustomer(
  db: TransactionalDatabase,
  customerId: string,
): Promise<number> {
  const rows = await db
    .select({ value: count() })
    .from(invoices)
    .innerJoin(projects, eq(invoices.projectId, projects.id))
    .where(
      and(eq(projects.customerId, customerId), inArray(invoices.status, ['issued', 'cancelled'])),
    );
  return rows[0]?.value ?? 0;
}

/**
 * Row-lock every invoice referencing a user as `created_by` or
 * `updated_by`. A user delete takes these before the user row: an
 * in-flight issuance of such a draft holds the invoice row without
 * touching the user row, so the delete must wait on the invoice to count
 * it as issued rather than cascade into it once frozen.
 */
export async function lockInvoicesReferencingUser(tx: TxHandle, userId: string): Promise<void> {
  await tx
    .select({ id: invoices.id })
    .from(invoices)
    .where(or(eq(invoices.createdBy, userId), eq(invoices.updatedBy, userId)))
    .for('update');
}

/**
 * Count issued + cancelled invoice rows that reference a user as
 * `created_by` or `updated_by`. AC-560: such rows are frozen, so the
 * user's hard-delete (`ON DELETE SET NULL`) is rejected. Drafts excluded.
 */
export async function countIssuedOrCancelledForUser(
  db: TransactionalDatabase,
  userId: string,
): Promise<number> {
  const rows = await db
    .select({ value: count() })
    .from(invoices)
    .where(
      and(
        or(eq(invoices.createdBy, userId), eq(invoices.updatedBy, userId)),
        inArray(invoices.status, ['issued', 'cancelled']),
      ),
    );
  return rows[0]?.value ?? 0;
}

/**
 * Allocate the next value in the gapless `(year, kind)` sequence inside
 * the supplied transaction (data-model.md §6.13). Implementation pattern
 * — a single atomic `INSERT … ON CONFLICT DO UPDATE … RETURNING`:
 *
 *   INSERT INTO invoice_sequence (year, kind, next_value) VALUES (y, k, 2)
 *     ON CONFLICT (year, kind) DO UPDATE
 *       SET next_value = invoice_sequence.next_value + 1,
 *           updated_at = NOW()
 *     RETURNING next_value;
 *
 * Whichever branch runs, the returned `next_value` is the POST-increment
 * value; the caller hands out `next_value - 1`. The pattern is the
 * canonical Postgres upsert for sequence-style claim:
 *
 *   - First allocation of `(year, kind)`: the INSERT succeeds at
 *     `next_value = 2`; we return 1 (post-increment − 1).
 *   - Subsequent allocation: the INSERT's PK collision triggers the
 *     `DO UPDATE`, post-increment runs, `next_value` returned is the
 *     new value; we return one less.
 *
 * Concurrency: the INSERT (or its conflict-triggered UPDATE) takes a
 * row-exclusive lock on the inserted / updated row that is held until
 * the transaction commits — equivalent to `SELECT FOR UPDATE` for
 * serialization purposes. A concurrent first-of-year racer hitting the
 * PK blocks on the existing INSERT's lock; when the first transaction
 * commits, the second's `ON CONFLICT` branch runs against the now-
 * existing row and produces the next value. A rollback returns the
 * value to the sequence (AC-695 gapless guarantee).
 *
 * The previous two-step shape (UPDATE-then-INSERT-on-miss) leaked PG
 * `23505 unique_violation` to the caller when two transactions raced
 * the first-of-year INSERT path (review finding M1). The atomic upsert
 * collapses both branches into one statement so PK contention is
 * resolved inside Postgres, not at the application layer.
 *
 * Caller passes the year and kind; the formatted string is built at the
 * call site via `formatInvoiceNumber`. Returns the integer suffix value.
 */
export async function allocateNextSequenceValue(
  tx: TransactionalDatabase,
  year: number,
  kind: InvoiceSequenceKind,
): Promise<number> {
  // Validate at the boundary — defense against a programming error
  // landing a non-pinned `kind` and falling through to a free-text
  // INSERT against the CHECK constraint.
  if (!INVOICE_SEQUENCE_KINDS.includes(kind)) {
    throw new Error(`allocateNextSequenceValue: invalid kind ${String(kind)}`);
  }

  // Single atomic upsert. The seed INSERT value is 2 so the
  // post-increment subtraction below produces 1 on first allocation;
  // the DO UPDATE branch increments by 1 every subsequent call.
  const result = await tx.execute(
    sql`INSERT INTO invoice_sequence (year, kind, next_value)
        VALUES (${year}, ${kind}, 2)
        ON CONFLICT (year, kind) DO UPDATE
          SET next_value = invoice_sequence.next_value + 1,
              updated_at = NOW()
        RETURNING next_value`,
  );

  const post = Number((result.rows[0] as { next_value: string | number }).next_value);
  return post - 1;
}

/**
 * Convenience — allocate + format in one call. Returns the canonical
 * `RE-YYYY-NNNN` / `ST-YYYY-NNNN` string.
 *
 * The shape is enforced by the `invoices_number_format` CHECK constraint
 * on INSERT. No application-side re-check: `year` is the year of the
 * caller's issue date and `value` a sequence integer, so nothing this
 * function can produce fails the constraint short of a corrupt
 * `invoice_sequence` row — which the constraint catches anyway.
 */
export async function allocateInvoiceNumber(
  tx: TransactionalDatabase,
  year: number,
  kind: InvoiceSequenceKind,
): Promise<{ value: number; number: string }> {
  const value = await allocateNextSequenceValue(tx, year, kind);
  return { value, number: formatInvoiceNumber(kind, year, value) };
}

// ---------------------------------------------------------------------
// Write functions — INSERT / UPDATE / DELETE primitives.
//
// All accept `MutatingDatabase` (the handle `mutate()` mints). The
// service-layer `mutate()` helper supplies the tx; the audit-row
// payload is constructed by the service from `before`/`after` it has
// in hand. Repo just writes.
// ---------------------------------------------------------------------

/**
 * Fields for inserting a fresh draft invoice. The full schema row is
 * constrained at insert time — every column needed for `status='draft'`
 * is passed in by the service after it has resolved the project, the
 * recipient overlay, and the placeholder issuer.
 */
export interface InsertInvoiceDraftFields {
  id: string;
  projectId: string;
  type: InvoiceType;
  performanceDate: Date | null;
  taxMode: TaxMode;
  profile: InvoiceProfile;
  issuer: InvoiceIssuerSnapshot;
  recipient: InvoiceRecipientSnapshot;
  lines: InvoiceLine[];
  deductions: InvoiceDeduction[];
  totals: InvoiceTotals;
  createdBy: string;
  updatedBy: string;
}

/**
 * INSERT a fresh draft row. The service supplies a pre-allocated id
 * and the snapshotted columns; this just writes the row and returns
 * it for the audit `after` payload.
 */
export async function insertInvoiceDraft(
  tx: MutatingDatabase,
  fields: InsertInvoiceDraftFields,
): Promise<InvoiceRow> {
  const rows = await tx
    .insert(invoices)
    .values({
      id: fields.id,
      projectId: fields.projectId,
      status: 'draft',
      type: fields.type,
      number: null,
      issueDate: null,
      performanceDate: fields.performanceDate,
      taxMode: fields.taxMode,
      profile: fields.profile,
      issuer: fields.issuer,
      recipient: fields.recipient,
      lines: fields.lines,
      deductions: fields.deductions,
      totals: fields.totals,
      cancellationOf: null,
      cancellationReason: null,
      renderedPdfBinaryDescriptorId: null,
      createdBy: fields.createdBy,
      updatedBy: fields.updatedBy,
    })
    .returning();
  return rows[0]!;
}

/**
 * Fields to patch on an existing draft row. The service has already
 * resolved overlays (recipient merge, totals re-derivation,
 * performanceDate semantics) and passes the post-patch values verbatim.
 */
export interface UpdateInvoiceDraftFields {
  taxMode: TaxMode;
  lines: InvoiceLine[];
  deductions: InvoiceDeduction[];
  totals: InvoiceTotals;
  recipient: InvoiceRecipientSnapshot;
  performanceDate: Date | null;
  updatedBy: string;
}

/**
 * UPDATE a draft row with the post-patch values. The service is
 * responsible for the status-frozen precondition (only drafts may be
 * patched); the repo writes whatever the service hands in.
 */
export async function updateInvoiceDraft(
  tx: MutatingDatabase,
  id: string,
  fields: UpdateInvoiceDraftFields,
): Promise<InvoiceRow> {
  const rows = await tx
    .update(invoices)
    .set({
      taxMode: fields.taxMode,
      lines: fields.lines,
      deductions: fields.deductions,
      totals: fields.totals,
      recipient: fields.recipient,
      performanceDate: fields.performanceDate,
      updatedAt: new Date(),
      updatedBy: fields.updatedBy,
    })
    .where(eq(invoices.id, id))
    .returning();
  return rows[0]!;
}

/**
 * Hard-delete a draft row. The service is responsible for the
 * status-frozen precondition; the repo just executes the DELETE.
 */
export async function deleteInvoiceDraft(tx: MutatingDatabase, id: string): Promise<void> {
  await tx.delete(invoices).where(eq(invoices.id, id));
}

/**
 * Fields written in the single combined UPDATE that flips a draft to
 * `issued`. The service does all the snapshotting (issuer block from
 * the live profile, totals re-derived from lines+taxMode, descriptor
 * id from the binary-pipeline persistRendered call) and passes the
 * final values verbatim.
 */
export interface ApplyIssuanceUpdateFields {
  number: string;
  /** The `YYYY-MM-DD` calendar date it is issued on. */
  issueDate: string;
  /** The instant of issuance. */
  issuedAt: Date;
  issuer: InvoiceIssuerSnapshot;
  recipient: InvoiceRecipientSnapshot;
  lines: InvoiceLine[];
  deductions: InvoiceDeduction[];
  totals: InvoiceTotals;
  taxMode: TaxMode;
  profile: InvoiceProfile;
  renderedPdfBinaryDescriptorId: string;
  updatedBy: string;
}

/**
 * The single UPDATE that flips draft→issued and writes the descriptor
 * in one statement (so the immutability trigger sees a single transition
 * from draft, not an UPDATE of an already-issued row). Called from the
 * issuance atom AFTER render + binary persist; ordering matters because
 * the persistence-layer immutability trigger blocks UPDATE-after-INSERT
 * on issued rows.
 */
export async function applyIssuanceUpdate(
  tx: MutatingDatabase,
  id: string,
  fields: ApplyIssuanceUpdateFields,
): Promise<InvoiceRow> {
  const rows = await tx
    .update(invoices)
    .set({
      status: 'issued',
      number: fields.number,
      issueDate: sql`${fields.issueDate}::date`,
      issuer: fields.issuer,
      recipient: fields.recipient,
      lines: fields.lines,
      deductions: fields.deductions,
      totals: fields.totals,
      taxMode: fields.taxMode,
      profile: fields.profile,
      renderedPdfBinaryDescriptorId: fields.renderedPdfBinaryDescriptorId,
      updatedAt: fields.issuedAt,
      updatedBy: fields.updatedBy,
    })
    .where(eq(invoices.id, id))
    .returning();
  return rows[0]!;
}

/**
 * Fields for inserting a Storno (cancellation) sibling row. The service
 * snapshots issuer/recipient/taxMode/profile/performanceDate from the
 * original byte-for-byte (AC-703), negates lines, deductions and totals,
 * and pre-allocates a number from the `(year, 'storno')` sequence. The
 * descriptor id comes from a separate render+persist that ran earlier
 * in the cancel atom (same immutability-trigger reason as issuance:
 * INSERT-then-UPDATE-descriptor is blocked).
 */
export interface InsertStornoInvoiceFields {
  id: string;
  projectId: string;
  number: string;
  type: typeof invoices.$inferInsert.type;
  /** The `YYYY-MM-DD` calendar date it is issued on. */
  issueDate: string;
  performanceDate: Date | null;
  taxMode: typeof invoices.$inferInsert.taxMode;
  profile: typeof invoices.$inferInsert.profile;
  issuer: typeof invoices.$inferInsert.issuer;
  recipient: typeof invoices.$inferInsert.recipient;
  lines: typeof invoices.$inferInsert.lines;
  deductions: typeof invoices.$inferInsert.deductions;
  totals: typeof invoices.$inferInsert.totals;
  cancellationOf: string;
  cancellationReason: string | null;
  renderedPdfBinaryDescriptorId: string;
  createdBy: string;
  updatedBy: string;
}

/**
 * INSERT a Storno (cancellation) sibling row at `status='issued'`. The
 * service has resolved every snapshotted field; this just writes the
 * row and returns it for the audit `after` payload.
 */
export async function insertStornoInvoice(
  tx: MutatingDatabase,
  fields: InsertStornoInvoiceFields,
): Promise<InvoiceRow> {
  const rows = await tx
    .insert(invoices)
    .values({
      id: fields.id,
      projectId: fields.projectId,
      status: 'issued',
      type: fields.type,
      number: fields.number,
      issueDate: sql`${fields.issueDate}::date`,
      performanceDate: fields.performanceDate,
      taxMode: fields.taxMode,
      profile: fields.profile,
      issuer: fields.issuer,
      recipient: fields.recipient,
      lines: fields.lines,
      deductions: fields.deductions,
      totals: fields.totals,
      cancellationOf: fields.cancellationOf,
      cancellationReason: fields.cancellationReason,
      renderedPdfBinaryDescriptorId: fields.renderedPdfBinaryDescriptorId,
      createdBy: fields.createdBy,
      updatedBy: fields.updatedBy,
    })
    .returning();
  return rows[0]!;
}

/**
 * Flip an original from `'issued'` to `'cancelled'` inside the cancel
 * atom. The DB-level immutability backstop (Phase A schema trigger)
 * allows exactly this one transition; touching any other column on an
 * issued row fails the constraint. `cancellation_reason` is deliberately
 * NOT written on the original — the reason is frozen on the Storno only
 * (per the brief).
 */
export async function applyCancellationFlip(
  tx: MutatingDatabase,
  id: string,
  userId: string,
  when: Date,
): Promise<InvoiceRow> {
  const rows = await tx
    .update(invoices)
    .set({
      status: 'cancelled',
      updatedAt: when,
      updatedBy: userId,
    })
    .where(eq(invoices.id, id))
    .returning();
  return rows[0]!;
}
