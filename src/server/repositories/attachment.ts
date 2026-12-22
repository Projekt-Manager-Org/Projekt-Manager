/**
 * Attachment repository — CRUD + scope-aware reads.
 *
 * Writes take `MutatingDatabase` (the handle `mutate()` mints; see
 * `src/server/db/connection.ts`) so a caller bypassing the service-
 * layer `mutate()` helper fails at tsc — ADR-0021's primary build-time
 * seam. Reads accept `Database | TxHandle` via the
 * `TransactionalDatabase` alias for parity with other repos.
 *
 * The `attachmentScopeForCaller` predicate in `scope.ts` lets worker-
 * visible rows narrow by `project_workers` membership (AC-767); this
 * module composes it into list / get-by-id queries.
 */

import { and, desc, eq, inArray, isNull, lt, notLike, sql } from 'drizzle-orm';
import type { Database, MutatingDatabase, TransactionalDatabase } from '../db/connection.js';
import { attachments, users } from '../db/schema.js';
import type { AttachmentKind, AttachmentLabel, AttachmentStatus } from '../../domain/types.js';
import type { AuthUser } from '../middleware/auth.js';
import { attachmentScopeForCaller } from './scope.js';

export type AttachmentRow = typeof attachments.$inferSelect;

/**
 * Read-side row shape: the attachment columns plus the uploader's display
 * name resolved via FK. `uploaderDisplayName` is null when the uploader
 * row is absent (FK was set null on user delete) or when the attachment
 * has no uploader (system-created — none today, but the column nullability
 * is preserved). Service layer reshapes this into the wire `Attachment`.
 */
export type AttachmentRowWithUploader = AttachmentRow & {
  uploaderDisplayName: string | null;
};

/**
 * Drizzle's leftJoin returns a nested `{ attachments: ..., users: ... }`
 * shape; flatten it into the read-row contract before returning so
 * downstream code stays unaware of the join.
 */
function flattenWithUploader(row: {
  attachments: AttachmentRow;
  users: { displayName: string } | null;
}): AttachmentRowWithUploader {
  return { ...row.attachments, uploaderDisplayName: row.users?.displayName ?? null };
}

/**
 * Key namespace of rendered invoice PDFs, written by
 * `InvoiceBinaryService` and by the takeout import restoring one. Those
 * rows are §147 AO records, not uploads: every read behind the attachment
 * surface excludes them (`notInvoicePdf`), so no attachment operation can
 * list, hide, restore, or serve one (AC-364). Only the invoice's own PDF
 * route reads them (data-model.md §5.15). The prefix is always minted
 * server-side; uploads land under `attachments/`.
 */
export const INVOICE_PDF_KEY_PREFIX = 'invoices/';

export function invoicePdfKey(projectId: string, descriptorId: string): string {
  return `${INVOICE_PDF_KEY_PREFIX}${projectId}/${descriptorId}.orig`;
}

/** WHERE fragment that keeps rendered invoice PDFs off the attachment surface. */
function notInvoicePdf() {
  return notLike(attachments.originalKey, `${INVOICE_PDF_KEY_PREFIX}%`);
}

export interface CreatePendingAttachmentInput {
  id?: string;
  projectId: string;
  kind: AttachmentKind;
  label: AttachmentLabel;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  originalKey: string;
  thumbKey: string | null;
  hasThumbnail: boolean;
  /**
   * Ciphertext byte count for the original blob — what the server signs
   * into the presigned PUT's Content-Length and re-asserts at HEAD time
   * (ADR-0024, AC-399). Distinct from plaintext `sizeBytes`.
   */
  ciphertextSizeBytes: number;
  /** Same for the thumbnail blob; null for non-photo / no-thumb rows. */
  ciphertextThumbSizeBytes: number | null;
  /**
   * Base64 of the operator-`age`-wrapped envelope of the per-blob DEK
   * for the original ciphertext (ADR-0024). The unwrapped DEK is never
   * persisted — this column is the entire crypto perimeter on B2.
   */
  wrappedDek: string;
  /** Same for the thumbnail; null for non-photo / no-thumb rows. */
  wrappedThumbDek: string | null;
  /**
   * Envelope-format discriminator (ADR-0024). Shared between
   * `wrappedDek` and `wrappedThumbDek`: 2 (envelope in the body header)
   * for every write since #1240, 1 (envelope in object metadata) before.
   * Readers refuse any other value.
   */
  wrappedDekVersion: number;
  createdBy: string | null;
}

/**
 * List attachments on a project, ANDed with the caller's scope predicate
 * so a worker sees only rows on projects they are assigned to. Excludes
 * `pending` rows — the list surface (AC-409) returns ready-only
 * rows; the service layer is responsible for that filter so repositories
 * stay composable. Rendered invoice PDFs are excluded (`notInvoicePdf`).
 */
export async function listByProject(
  db: Database,
  projectId: string,
  caller: AuthUser,
): Promise<AttachmentRowWithUploader[]> {
  const scope = attachmentScopeForCaller(caller);
  const conditions = [
    eq(attachments.projectId, projectId),
    eq(attachments.status, 'ready'),
    notInvoicePdf(),
  ];
  if (scope) conditions.push(scope);
  const rows = await db
    .select({ attachments, users: { displayName: users.displayName } })
    .from(attachments)
    .leftJoin(users, eq(attachments.createdBy, users.id))
    .where(and(...conditions))
    .orderBy(desc(attachments.createdAt), desc(attachments.id));
  return rows.map(flattenWithUploader);
}

/**
 * Get a single attachment by id WITHOUT the scope predicate. Used by
 * the service layer's get-by-id which decides `404 / 403 / 200` with a
 * distinct scope lookup (parallel to `getProject` in `project-read.ts`).
 * A rendered invoice PDF reads as absent (`notInvoicePdf`), so every
 * by-id attachment operation answers 404 for it.
 */
export async function getById(
  db: TransactionalDatabase,
  id: string,
): Promise<AttachmentRowWithUploader | null> {
  const rows = await db
    .select({ attachments, users: { displayName: users.displayName } })
    .from(attachments)
    .leftJoin(users, eq(attachments.createdBy, users.id))
    .where(and(eq(attachments.id, id), notInvoicePdf()))
    .limit(1);
  const row = rows[0];
  return row ? flattenWithUploader(row) : null;
}

export async function createPending(
  db: MutatingDatabase,
  input: CreatePendingAttachmentInput,
): Promise<AttachmentRow> {
  const rows = await db
    .insert(attachments)
    .values({
      ...(input.id !== undefined ? { id: input.id } : {}),
      projectId: input.projectId,
      status: 'pending',
      kind: input.kind,
      label: input.label,
      filename: input.filename,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      originalKey: input.originalKey,
      thumbKey: input.thumbKey,
      hasThumbnail: input.hasThumbnail,
      ciphertextSizeBytes: input.ciphertextSizeBytes,
      ciphertextThumbSizeBytes: input.ciphertextThumbSizeBytes,
      wrappedDek: input.wrappedDek,
      wrappedThumbDek: input.wrappedThumbDek,
      wrappedDekVersion: input.wrappedDekVersion,
      createdBy: input.createdBy,
    })
    .returning();
  return rows[0]!;
}

/**
 * Flip `pending` → `ready` conditionally and persist the per-version-id
 * pair captured at HEAD-verify time (ADR-0022). Returns the updated row
 * when the status transition was applied; returns null when the row is
 * gone OR already at `ready` — the service layer distinguishes those
 * cases via a follow-up read (404 vs 409; AC-403).
 *
 * The WHERE predicate on `status = 'pending'` is the atomic guard that
 * turns the two-call flow (read → write) into a single CAS.
 *
 * `thumbVersionId` is set in tandem with `versionId` for photos
 * (`hasThumbnail=true`); for binaries it is null, mirroring `thumbKey`.
 * Both are captured from the bucket's HEAD response — the version that
 * is current immediately post-upload is what restore must recreate.
 */
export async function markReady(
  db: MutatingDatabase,
  id: string,
  versions: { versionId: string | null; thumbVersionId: string | null },
): Promise<AttachmentRowWithUploader | null> {
  const rows = await db
    .update(attachments)
    .set({
      status: 'ready',
      versionId: versions.versionId,
      thumbVersionId: versions.thumbVersionId,
    })
    .where(and(eq(attachments.id, id), eq(attachments.status, 'pending')))
    .returning();
  if (!rows[0]) return null;
  // Re-read inside the same tx to pick up the uploader display name via
  // the JOIN; UPDATE...RETURNING cannot select joined columns directly.
  return getById(db, id);
}

/**
 * Hard-delete by id. Returns the deleted row (for audit-payload capture)
 * or null when the row did not exist.
 *
 * Used by the orphan reaper (pending rows that never reached the audit
 * chain) and by the project-delete cascade (the project row's audit
 * carries the destruction; per-attachment audit rows would duplicate
 * that). User-initiated removals go through `markHidden` instead —
 * those are reversible and need their own audit row.
 */
export async function deleteById(db: MutatingDatabase, id: string): Promise<AttachmentRow | null> {
  const rows = await db.delete(attachments).where(eq(attachments.id, id)).returning();
  return rows[0] ?? null;
}

/**
 * Flip `ready` → `hidden`, stamp `hidden_at` (default now; the boot
 * reconcile passes when the content was hidden — AC-802). Returns the updated
 * row when the transition was applied; null when the row is gone or
 * already in another state. Atomic CAS via the WHERE on `status='ready'`.
 *
 * Pending rows can never reach hidden — they are reaped by the orphan
 * reaper (their backing upload never completed; there is nothing to
 * restore). Hidden rows are idempotent at the API level — a second
 * DELETE returns 409 because this returns null.
 */
export async function markHidden(
  db: MutatingDatabase,
  id: string,
  hiddenAt: Date = new Date(),
): Promise<AttachmentRowWithUploader | null> {
  const rows = await db
    .update(attachments)
    .set({ status: 'hidden', hiddenAt })
    .where(and(eq(attachments.id, id), eq(attachments.status, 'ready')))
    .returning();
  if (!rows[0]) return null;
  return getById(db, id);
}

/**
 * Flip `hidden` → `ready` and clear `hidden_at`. Atomic CAS on
 * `status='hidden'` — the WHERE predicate turns the read+write into a
 * single conditional update. Returns the updated row when the
 * transition was applied; null on CAS-loss (the row was not in
 * `hidden` at the moment of the UPDATE).
 *
 * The version_id pair is intentionally NOT touched here. Restore is a
 * two-phase operation: this CAS locks the row first, then the service
 * issues `copyFromVersion` (storage round-trip), then writes the
 * fresh version-ids via `setVersionIds`. Splitting the writes lets a
 * storage failure roll back the status flip via the surrounding
 * transaction without producing orphan storage versions.
 */
export async function markRestored(
  db: MutatingDatabase,
  id: string,
): Promise<AttachmentRowWithUploader | null> {
  const rows = await db
    .update(attachments)
    .set({ status: 'ready', hiddenAt: null })
    .where(and(eq(attachments.id, id), eq(attachments.status, 'hidden')))
    .returning();
  if (!rows[0]) return null;
  return getById(db, id);
}

/**
 * Overwrite the `version_id` / `thumb_version_id` pair on a row that
 * the caller already holds a row-level lock on (typically via a prior
 * CAS in the same transaction). No status predicate — this is the
 * second phase of the restore flow where the surrounding transaction's
 * lock guarantees no concurrent writer is racing the same row.
 *
 * Returns the updated row (with uploader display name re-fetched) or
 * null when the id does not exist.
 */
export async function setVersionIds(
  db: MutatingDatabase,
  id: string,
  versions: { versionId: string | null; thumbVersionId: string | null },
): Promise<AttachmentRowWithUploader | null> {
  const rows = await db
    .update(attachments)
    .set({ versionId: versions.versionId, thumbVersionId: versions.thumbVersionId })
    .where(eq(attachments.id, id))
    .returning();
  if (!rows[0]) return null;
  return getById(db, id);
}

/**
 * List rows in the project's Papierkorb — `status='hidden'`, ordered by
 * `hiddenAt` desc so the most-recent removals surface first. Same scope
 * predicate as the live list (worker visibility narrowing) so the type
 * shape is consistent; the calling service layer enforces "owner / office
 * only" via `attachment:trash` permission, so workers never reach this.
 */
export async function listHiddenByProject(
  db: Database,
  projectId: string,
  caller: AuthUser,
): Promise<AttachmentRowWithUploader[]> {
  const scope = attachmentScopeForCaller(caller);
  // No API path hides a rendered invoice PDF; the filter keeps one
  // hidden by other means (direct SQL) out of the Papierkorb too.
  const conditions = [
    eq(attachments.projectId, projectId),
    eq(attachments.status, 'hidden'),
    notInvoicePdf(),
  ];
  if (scope) conditions.push(scope);
  const rows = await db
    .select({ attachments, users: { displayName: users.displayName } })
    .from(attachments)
    .leftJoin(users, eq(attachments.createdBy, users.id))
    .where(and(...conditions))
    .orderBy(desc(attachments.hiddenAt), desc(attachments.id));
  return rows.map(flattenWithUploader);
}

/**
 * List pending rows older than the cutoff time. Used by the orphan
 * reaper (AC-408).
 */
export async function listOrphans(db: Database, cutoffTime: Date): Promise<AttachmentRow[]> {
  return db
    .select()
    .from(attachments)
    .where(and(eq(attachments.status, 'pending'), lt(attachments.createdAt, cutoffTime)));
}

/**
 * Fetch attachments on a project regardless of status — used by the
 * bulk-download service to detect pending rows inside the batch
 * (AC-414: a pending or hidden id rejects the whole batch).
 *
 * The caller's scope predicate is ANDed into the query per ADR-0019,
 * so a scoped caller hitting ids on an unassigned project gets an
 * empty result set at the repo layer. The service layer's
 * `isProjectInScope` precondition still runs first — defence in depth.
 */
export async function listByIdsForProject(
  db: Database,
  projectId: string,
  ids: string[],
  caller: AuthUser,
): Promise<AttachmentRow[]> {
  if (ids.length === 0) return [];
  const scope = attachmentScopeForCaller(caller);
  const conditions = [
    eq(attachments.projectId, projectId),
    inArray(attachments.id, ids),
    notInvoicePdf(),
  ];
  if (scope) conditions.push(scope);
  return db
    .select()
    .from(attachments)
    .where(and(...conditions));
}

/**
 * Collect every attachment key (original + thumb) for a project, with
 * status. Used by the purge cascade so the storage-side cleanup can
 * fire after the DB transaction commits (AC-428), and so the caller
 * can gate `storage_usage_changed` emission on whether the cascade
 * removed any byte-bearing rows (AC-833 — pending rows contribute zero
 * to every counter, so a purge whose attachments were all `pending`
 * does not move the global figure).
 */
export async function listKeysForProject(
  db: TransactionalDatabase,
  projectId: string,
): Promise<Array<{ originalKey: string; thumbKey: string | null; status: AttachmentStatus }>> {
  const rows = await db
    .select({
      originalKey: attachments.originalKey,
      thumbKey: attachments.thumbKey,
      status: attachments.status,
    })
    .from(attachments)
    .where(eq(attachments.projectId, projectId));
  return rows as Array<{ originalKey: string; thumbKey: string | null; status: AttachmentStatus }>;
}

/**
 * Get a single attachment row by id, rendered invoice PDFs included
 * (unlike `getById`). Returns null when absent.
 */
export async function getByIdIncludingInvoicePdf(
  db: Database,
  id: string,
): Promise<AttachmentRow | null> {
  const rows = await db.select().from(attachments).where(eq(attachments.id, id)).limit(1);
  return rows[0] ?? null;
}

/**
 * The storage key and wrapped DEK of exactly these attachment ids, with
 * no status or invoice-PDF filter.
 */
export async function listKeysByIds(
  db: Database,
  ids: string[],
): Promise<
  Array<{ id: string; originalKey: string; wrappedDek: string | null; wrappedDekVersion: number }>
> {
  return db
    .select({
      id: attachments.id,
      originalKey: attachments.originalKey,
      wrappedDek: attachments.wrappedDek,
      wrappedDekVersion: attachments.wrappedDekVersion,
    })
    .from(attachments)
    .where(inArray(attachments.id, ids));
}

/** The trigger-maintained `project_storage_usage` totals, summed across every project. */
export async function sumStorageUsage(db: Database): Promise<{
  ready_plain: string | number;
  hidden_plain: string | number;
  ready_cipher: string | number;
  hidden_cipher: string | number;
}> {
  const r = await db.execute(sql`
    SELECT
      COALESCE(SUM(space_ready_bytes), 0)::bigint AS ready_plain,
      COALESCE(SUM(space_hidden_bytes), 0)::bigint AS hidden_plain,
      COALESCE(SUM(ciphertext_ready_bytes), 0)::bigint AS ready_cipher,
      COALESCE(SUM(ciphertext_hidden_bytes), 0)::bigint AS hidden_cipher
    FROM project_storage_usage
  `);
  return r.rows[0] as {
    ready_plain: string | number;
    hidden_plain: string | number;
    ready_cipher: string | number;
    hidden_cipher: string | number;
  };
}

/** Complete attachments outside the Papierkorb — invoice documents excluded (AC-364). */
export async function listReadyAttachments(db: TransactionalDatabase): Promise<AttachmentRow[]> {
  return db
    .select()
    .from(attachments)
    .where(and(eq(attachments.status, 'ready'), notInvoicePdf()));
}

/**
 * Collect every attachment key in the table. Used by the override-import
 * path so the bytes left over from the prior dataset can be hidden after
 * the TRUNCATE commits — without this, the orphaned objects sit as
 * current versions of unreferenced keys and the lifecycle policy
 * (which only reaps noncurrent versions) leaves them forever. The bucket
 * orphan prune reads it too: it must return every status, or the prune
 * would hide keys still in use.
 */
export async function listAllKeys(
  db: TransactionalDatabase,
): Promise<Array<{ originalKey: string; thumbKey: string | null }>> {
  return db
    .select({ originalKey: attachments.originalKey, thumbKey: attachments.thumbKey })
    .from(attachments);
}

/** Whole seconds left before the orphan reaper may delete the row. */
function secondsBeforeDeadline(deadlineSeconds: number) {
  return sql<number>`floor(extract(epoch from (${attachments.createdAt} + make_interval(secs => ${deadlineSeconds}) - now())))::int`;
}

/**
 * The pending upload `sign` may sign PUTs for (AC-798): the caller's own,
 * in the URL's project, not signed yet, before the sign deadline
 * (seconds after creation).
 */
function signableUpload(
  ids: { attachmentId: string; projectId: string; createdBy: string },
  deadlineSeconds: number,
) {
  return and(
    eq(attachments.id, ids.attachmentId),
    eq(attachments.projectId, ids.projectId),
    eq(attachments.createdBy, ids.createdBy),
    eq(attachments.status, 'pending'),
    notInvoicePdf(),
    isNull(attachments.signedAt),
    sql`${secondsBeforeDeadline(deadlineSeconds)} >= 1`,
  );
}

/** The upload `sign` may sign, or null (AC-798). */
export async function getPendingUploadForSign(
  db: TransactionalDatabase,
  ids: { attachmentId: string; projectId: string; createdBy: string },
  deadlineSeconds: number,
): Promise<AttachmentRow | null> {
  const rows = await db
    .select()
    .from(attachments)
    .where(signableUpload(ids, deadlineSeconds))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Mark the upload signed, atomically: of two concurrent `sign` calls one
 * claims it, the other gets null (AC-798). Returns the whole seconds
 * left before the sign deadline — the cap on the PUT URL's lifetime —
 * or null.
 */
export async function claimPendingUploadForSign(
  db: MutatingDatabase,
  ids: { attachmentId: string; projectId: string; createdBy: string },
  deadlineSeconds: number,
): Promise<number | null> {
  const rows = await db
    .update(attachments)
    .set({ signedAt: sql`now()` })
    .where(signableUpload(ids, deadlineSeconds))
    .returning({ remainingSeconds: secondsBeforeDeadline(deadlineSeconds) });
  return rows[0]?.remainingSeconds ?? null;
}

/**
 * Delete pending rows older than cutoff. Returns the deleted rows (for
 * storage-side cleanup + count). The reaper's call is the `orphan-reap`
 * audit exemption: the rows never entered the domain (AC-408).
 */
export async function deleteOrphans(
  db: MutatingDatabase,
  cutoffTime: Date,
): Promise<AttachmentRow[]> {
  return db
    .delete(attachments)
    .where(and(eq(attachments.status, 'pending'), lt(attachments.createdAt, cutoffTime)))
    .returning();
}

/**
 * List rows eligible for the hidden reaper (AC-426): rows
 * at `status = 'hidden'` whose age past `hiddenAt` exceeds the TTL.
 *
 * Read outside the per-row transaction so the reaper can iterate one-
 * mutate-per-row without holding a long-lived lock; the per-row CAS in
 * `deleteHiddenForReap` re-asserts `status = 'hidden'` at delete time
 * to fence a concurrent restore that landed between this read and the
 * delete.
 */
export async function findHiddenForReap(db: Database, cutoffTime: Date): Promise<AttachmentRow[]> {
  return db
    .select()
    .from(attachments)
    .where(and(eq(attachments.status, 'hidden'), lt(attachments.hiddenAt, cutoffTime)));
}

/**
 * CAS DELETE inside the per-row `mutate()` transaction. The
 * `status = 'hidden'` predicate guards against a concurrent restore
 * that flipped the row to `ready` after `findHiddenForReap` snapshot
 * it. Returns the deleted row on success, or `undefined` on CAS-loss
 * — the caller throws a sentinel so the surrounding `mutate()`
 * transaction rolls back the audit insert.
 */
export async function deleteHiddenForReap(
  tx: MutatingDatabase,
  id: string,
): Promise<AttachmentRow | undefined> {
  const rows = await tx
    .delete(attachments)
    .where(and(eq(attachments.id, id), eq(attachments.status, 'hidden')))
    .returning();
  return rows[0];
}

/**
 * Fields for the rendered-invoice-PDF descriptor row written by
 * `InvoiceBinaryService.persistRendered`. The schema's
 * `attachments_wrapped_dek_required_when_ready` CHECK demands the
 * wrapped envelope + ciphertext size are non-null at `status='ready'`
 * — the service computes both upfront (DEK wrap + AES-GCM ciphertext
 * byte count) and passes them in here. The PUT carries the object's
 * own Compliance lock (`INVOICE_OBJECT_LOCK_DAYS`, AC-710); the row is
 * just the descriptor.
 */
export interface InsertRenderedInvoiceBinaryFields {
  id: string;
  projectId: string;
  filename: string;
  sizeBytes: number;
  originalKey: string;
  ciphertextSizeBytes: number;
  /**
   * VersionId resolved by the service via a post-PUT HEAD against the
   * bucket. The HEAD is cheap (no body fetch) and lets the Papierkorb
   * restore primitive address the current version later. Null on
   * unversioned buckets (defense in depth — boot-time assertions make
   * those unreachable).
   */
  versionId: string | null;
  /**
   * Base64 of the operator-`age`-wrapped envelope of the per-blob DEK
   * for the rendered PDF ciphertext (ADR-0024). Required at
   * `status='ready'` by the schema CHECK; never persisted unwrapped.
   */
  wrappedDek: string;
  wrappedDekVersion: number;
  createdBy: string;
}

/**
 * INSERT the rendered-invoice-PDF descriptor row at `status='ready'`.
 * Called from inside the issuance / cancel transactions, so a fault
 * after the bucket PUT rolls back the row insert and leaves the object
 * behind.
 *
 * That orphan is NOT reaped by the attachment-orphan reaper. The reaper
 * deletes rows matching `status = 'pending'` (`deleteOrphans`) and hides
 * their keys; a rolled-back insert leaves no row at all, so there is
 * nothing for it to match and the object leaks indefinitely. An earlier
 * version of this comment claimed the opposite — it was wrong.
 *
 * Cleanup is the periodic bucket-orphan sweep (`pruneBucketOrphans`,
 * issue #169): it diffs the bucket against this table and hides the
 * difference within a day. Reordering to row-before-PUT — the way
 * `AttachmentService.initUpload` does — was weighed in #169 and
 * dropped: it only shortens an invisible object's life to ~20 minutes,
 * and would restructure the issuance transaction to do it.
 *
 * Pinned fields:
 *   - `kind='binary'` / `label='rechnung'` — rendered invoice PDFs
 *     are surfaced via `GET /api/invoices/:id/pdf` only; the key under
 *     `INVOICE_PDF_KEY_PREFIX` keeps the row off the attachment surface.
 *   - `mimeType='application/pdf'`.
 *   - `hasThumbnail=false` / `thumb*` columns null — invoices have
 *     no thumbnail today.
 *   - `hiddenAt=null` — never enters the trash flow.
 */
export async function insertRenderedInvoiceBinary(
  tx: MutatingDatabase,
  fields: InsertRenderedInvoiceBinaryFields,
): Promise<void> {
  await tx.insert(attachments).values({
    id: fields.id,
    projectId: fields.projectId,
    status: 'ready',
    kind: 'binary',
    label: 'rechnung',
    filename: fields.filename,
    mimeType: 'application/pdf',
    sizeBytes: fields.sizeBytes,
    originalKey: fields.originalKey,
    thumbKey: null,
    hasThumbnail: false,
    ciphertextSizeBytes: fields.ciphertextSizeBytes,
    ciphertextThumbSizeBytes: null,
    versionId: fields.versionId,
    thumbVersionId: null,
    wrappedDek: fields.wrappedDek,
    wrappedThumbDek: null,
    wrappedDekVersion: fields.wrappedDekVersion,
    hiddenAt: null,
    createdBy: fields.createdBy,
  });
}

/**
 * INSERT one attachment row restored from a takeout archive, its id,
 * `createdBy` and `createdAt` preserved. The caller holds the `restore`
 * audit exemption: the restore records one `data_import` row (AC-332).
 */
export async function insertRestored(
  db: MutatingDatabase,
  row: typeof attachments.$inferInsert,
): Promise<void> {
  await db.insert(attachments).values(row);
}

export type { AttachmentStatus };
