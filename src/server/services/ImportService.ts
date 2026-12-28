/**
 * Unified business-data restore. See ADR-0018 and data-model.md §5.8.
 *
 * Empty target → proceed; non-empty target → refuse unless the caller sets
 * `override`, which wipes the importable set in the same transaction. IDs
 * are preserved.
 *
 * Issue #230 expanded the importable set to all user-meaningful business
 * state: `users`, `company_profile`, `invoices`, `invoice_sequence` join
 * the existing `customers`, `projects`, `project_workers`; later
 * `project_messages`. Refs
 * (`createdBy`, `updatedBy`, `project_workers.userId`, etc.) resolve
 * strictly against `envelope.users`: after the import the target holds the
 * envelope's users, so the envelope is the sole authoritative source.
 * MISSING_USER_REFS signals a hand-edited or partial envelope.
 *
 * Invoices have a self-FK (`cancellationOf` → `invoices.id` for Storno
 * rows); the importer inserts originals first, then Stornos, in two
 * separate `insert().values()` calls. The envelope arrives ordered by
 * the exporter `(cancellation_of NULLS FIRST, id)`, but the importer
 * re-slices on its own — a hand-edited envelope may reorder.
 */

import { randomUUID } from 'node:crypto';
import type { Database, TransactionalDatabase } from '../db/connection.js';
import {
  importDropsIssuedInvoices,
  missingUserRefs,
  restoreConfirmationMismatch,
  schemaVersionMismatch,
  targetNotEmpty,
  validationError,
} from '../errors.js';
import { STRINGS } from '../../config/strings.js';
import { restorePhraseMatches } from '../../config/dataExchangeConfig.js';
import {
  SCHEMA_VERSION,
  type Envelope,
  type EnvelopeCompanyProfile,
  type EnvelopeCustomer,
  type EnvelopeInvoice,
  type EnvelopeInvoiceSequence,
  type EnvelopeProject,
  type EnvelopeProjectMessage,
  type EnvelopeAssignment,
  type EnvelopeUser,
  type ImportOptions,
  type ImportResult,
  type MissingUserReference,
  type MissingUserRefsPayload,
  type ValidationIssue,
} from '../../domain/dataExchange.js';
import { isMessageText } from '../../domain/projectMessages.js';
import { listAllKeys } from '../repositories/attachment.js';
import { insertAuditEntry } from '../repositories/audit.js';
import {
  findInvoiceSequences,
  findRestoreTargetPresence,
  insertBusinessData,
  lockNumberedInvoices,
  wipeBusinessData,
  type InvoiceSequenceRow,
} from '../repositories/businessData.js';
import type { AttachmentStorageClient } from '../storage/client.js';
import { bestEffortHideStorageKeys } from './AttachmentService.js';
import type { ServiceLogger } from './Logger.js';
import { exemptFromAudit } from './mutate.js';
import { emitProjectChanged } from '../sse/emitters.js';
import type { AuthUser } from '../middleware/auth.js';
import {
  computeInvoiceTotals,
  invalidStoredLineFields,
  invoiceTotalsMatch,
  overLimitInvoiceFields,
  TAX_MODES,
  taxRatesFor,
} from '../../domain/invoice.js';

/** An address has all of street, zip and city (data-model.md §5.1, §5.6). */
function isPartialAddress(a: { street: unknown; zip: unknown; city: unknown }): boolean {
  return [a.street, a.zip, a.city].some((v) => typeof v !== 'string' || v.trim().length === 0);
}

/**
 * Within-envelope structural checks — uniqueness of keys that become DB
 * constraints on insert, plus referential integrity between tables. Row-level
 * column validation is left to the DB, except invoice fields §5.15
 * constrains and the DB does not, and the text of a message (AC-593). This pre-check exists so the import fails
 * cleanly (422) before TRUNCATE rather than bubbling a 23505 through as a
 * generic 500.
 */
function validateEnvelope(envelope: Envelope): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  // Uniqueness: users id (pkey) and username (unique)
  const userIds = new Set<string>();
  const usernames = new Set<string>();
  for (let i = 0; i < envelope.users.length; i++) {
    const u = envelope.users[i]!;
    if (userIds.has(u.id)) {
      issues.push({
        path: `users[${i}].id`,
        message: `duplicate user id ${u.id} within envelope`,
      });
    }
    userIds.add(u.id);
    if (usernames.has(u.username)) {
      issues.push({
        path: `users[${i}].username`,
        message: `duplicate username ${u.username} within envelope`,
      });
    }
    usernames.add(u.username);
  }

  // Singleton: company_profile MUST be exactly one row. The target table
  // enforces a singleton invariant via UNIQUE on a boolean discriminator
  // + CHECK; an envelope with two rows would fail the INSERT with 23505,
  // and an envelope with zero rows means the importing instance has no
  // restored profile when invoice issuance reads it. Every well-formed
  // envelope (issue #230) carries the singleton — the seed assembles it
  // through `buildBusinessEnvelope`, and the business-data export
  // (`ExportService`) always emits the single seeded row.
  if (envelope.company_profile.length !== 1) {
    issues.push({
      path: 'company_profile',
      message: `expected exactly one company_profile row, got ${envelope.company_profile.length}`,
    });
  }

  // Uniqueness: customer id (pkey)
  const customerIds = new Set<string>();
  for (let i = 0; i < envelope.customers.length; i++) {
    const c = envelope.customers[i]!;
    if (customerIds.has(c.id)) {
      issues.push({
        path: `customers[${i}].id`,
        message: `duplicate customer id ${c.id} within envelope`,
      });
    }
    customerIds.add(c.id);
  }

  // Uniqueness: project id (pkey) and project number (unique)
  const projectIds = new Set<string>();
  const projectNumbers = new Set<string>();
  for (let i = 0; i < envelope.projects.length; i++) {
    const p = envelope.projects[i]!;
    if (projectIds.has(p.id)) {
      issues.push({
        path: `projects[${i}].id`,
        message: `duplicate project id ${p.id} within envelope`,
      });
    }
    projectIds.add(p.id);
    if (projectNumbers.has(p.number)) {
      issues.push({
        path: `projects[${i}].number`,
        message: `duplicate project number ${p.number} within envelope`,
      });
    }
    projectNumbers.add(p.number);
  }

  // Uniqueness: project_workers composite (projectId, userId)
  const assignmentKeys = new Set<string>();
  for (let i = 0; i < envelope.project_workers.length; i++) {
    const pw = envelope.project_workers[i]!;
    const key = `${pw.projectId}|${pw.userId}`;
    if (assignmentKeys.has(key)) {
      issues.push({
        path: `project_workers[${i}]`,
        message: `duplicate project_worker assignment (projectId=${pw.projectId}, userId=${pw.userId}) within envelope`,
      });
    }
    assignmentKeys.add(key);
  }

  // Uniqueness: message id (pkey)
  const messageIds = new Set<string>();
  for (let i = 0; i < envelope.project_messages.length; i++) {
    const m = envelope.project_messages[i]!;
    if (messageIds.has(m.id)) {
      issues.push({
        path: `project_messages[${i}].id`,
        message: `duplicate message id ${m.id} within envelope`,
      });
    }
    messageIds.add(m.id);
  }

  // Uniqueness: invoice id (pkey) and invoice number (unique, non-null only).
  // The DB enforces uniqueness with a partial unique index on `number WHERE
  // number IS NOT NULL`; many drafts may share a null number per project.
  const invoiceIds = new Set<string>();
  const invoiceNumbers = new Set<string>();
  // Track each invoice id's own cancellationOf so the cancellation-target
  // check below can reject Storno-of-Storno chains (the de facto domain
  // is "originals get cancelled" — chains never appear in real usage and
  // the two-pass insert in `import()` only handles a single Storno
  // layer per id).
  const invoiceCancellationOf = new Map<string, string | null>();
  for (let i = 0; i < envelope.invoices.length; i++) {
    const inv = envelope.invoices[i]!;
    if (invoiceIds.has(inv.id)) {
      issues.push({
        path: `invoices[${i}].id`,
        message: `duplicate invoice id ${inv.id} within envelope`,
      });
    }
    invoiceIds.add(inv.id);
    invoiceCancellationOf.set(inv.id, inv.cancellationOf);
    if (inv.number !== null) {
      if (invoiceNumbers.has(inv.number)) {
        issues.push({
          path: `invoices[${i}].number`,
          message: `duplicate invoice number ${inv.number} within envelope`,
        });
      }
      invoiceNumbers.add(inv.number);
    }
  }

  // Uniqueness: invoice_sequence composite (year, kind) pkey.
  const sequenceKeys = new Set<string>();
  for (let i = 0; i < envelope.invoice_sequence.length; i++) {
    const seq = envelope.invoice_sequence[i]!;
    const key = `${seq.year}|${seq.kind}`;
    if (sequenceKeys.has(key)) {
      issues.push({
        path: `invoice_sequence[${i}]`,
        message: `duplicate invoice_sequence row (year=${seq.year}, kind=${seq.kind}) within envelope`,
      });
    }
    sequenceKeys.add(key);
  }

  // Referential integrity: project→customer, assignment→project,
  // message→project, invoice→project, invoice.cancellationOf→invoice.
  for (let i = 0; i < envelope.projects.length; i++) {
    const p = envelope.projects[i]!;
    if (!customerIds.has(p.customerId)) {
      issues.push({
        path: `projects[${i}].customerId`,
        message: `customerId ${p.customerId} not present in envelope.customers`,
      });
    }
  }

  // AC-485: siteAddress is all-or-nothing — null (site = customer
  // billing address) or a fully populated triple. A partial fill
  // (any empty-string component) is rejected here to mirror the
  // POST /api/projects backstop, so a hand-edited or round-tripped
  // envelope cannot land malformed rows that the form layer would
  // refuse.
  for (let i = 0; i < envelope.projects.length; i++) {
    const p = envelope.projects[i]!;
    if (p.siteAddress == null || !isPartialAddress(p.siteAddress)) continue;
    issues.push({
      path: `projects[${i}].siteAddress`,
      message: `partial siteAddress (street/zip/city must all be non-empty, or the whole field must be null)`,
    });
  }

  // AC-521: the same all-or-nothing rule for the billing address.
  for (let i = 0; i < envelope.customers.length; i++) {
    const address = envelope.customers[i]!.address;
    if (address == null || !isPartialAddress(address)) continue;
    issues.push({
      path: `customers[${i}].address`,
      message: `partial address (street/zip/city must all be non-empty, or the whole field must be null)`,
    });
  }

  for (let i = 0; i < envelope.project_workers.length; i++) {
    const pw = envelope.project_workers[i]!;
    if (!projectIds.has(pw.projectId)) {
      issues.push({
        path: `project_workers[${i}].projectId`,
        message: `projectId ${pw.projectId} not present in envelope.projects`,
      });
    }
  }

  for (let i = 0; i < envelope.invoices.length; i++) {
    const inv = envelope.invoices[i]!;
    if (!projectIds.has(inv.projectId)) {
      issues.push({
        path: `invoices[${i}].projectId`,
        message: `projectId ${inv.projectId} not present in envelope.projects`,
      });
    }
    if (inv.cancellationOf !== null) {
      if (!invoiceIds.has(inv.cancellationOf)) {
        issues.push({
          path: `invoices[${i}].cancellationOf`,
          message: `cancellationOf ${inv.cancellationOf} not present in envelope.invoices`,
        });
      } else if (invoiceCancellationOf.get(inv.cancellationOf) !== null) {
        // ST→ST: this row's cancellation target is itself a Storno. The
        // two-pass insert partitions on `cancellationOf IS NULL` and
        // does not topologically order Stornos; under arbitrary
        // envelope ordering a chain Storno→Storno would FK-violate at
        // pass 2. Real issuance never produces chains (a Storno is
        // terminal), so reject the envelope rather than complicate
        // the importer.
        issues.push({
          path: `invoices[${i}].cancellationOf`,
          message: `cancellationOf ${inv.cancellationOf} is itself a Storno (chains not permitted)`,
        });
      }
    }
  }

  for (let i = 0; i < envelope.project_messages.length; i++) {
    const m = envelope.project_messages[i]!;
    if (!projectIds.has(m.projectId)) {
      issues.push({
        path: `project_messages[${i}].projectId`,
        message: `projectId ${m.projectId} not present in envelope.projects`,
      });
    }
    if (!isMessageText(m.text)) {
      issues.push({
        path: `project_messages[${i}].text`,
        message: 'text is blank or over its length limit',
      });
    }
  }

  // AC-593: invoice tax mode, lines, totals and text lengths pass the
  // write rules (data-model.md §5.15). An issued row is frozen as
  // imported, so a violation is rejected, never re-derived.
  for (let i = 0; i < envelope.invoices.length; i++) {
    const inv = envelope.invoices[i]!;
    for (const field of overLimitInvoiceFields(inv)) {
      issues.push({
        path: `invoices[${i}].${field}`,
        message: `${field} is over its length limit`,
      });
    }
    // Totals derive from the mode; an unknown one would be read as
    // `standard`, so it skips the totals check, and its lines check
    // against the full §5.15 rate set.
    const modeValid = TAX_MODES.includes(inv.taxMode);
    if (!modeValid) {
      issues.push({
        path: `invoices[${i}].taxMode`,
        message: 'taxMode is not a supported tax mode',
      });
    }
    if (!Array.isArray(inv.lines)) {
      issues.push({ path: `invoices[${i}].lines`, message: 'lines is not an array' });
      continue;
    }
    const lineIssues = inv.lines.flatMap((line, j) =>
      invalidStoredLineFields(line, modeValid ? taxRatesFor(inv.taxMode) : undefined).map(
        (field) => ({
          path: `invoices[${i}].lines[${j}].${field}`,
          message: `${field} breaks the invoice line rules`,
        }),
      ),
    );
    issues.push(...lineIssues);
    // Totals derive only from valid lines; a broken line rejects the
    // invoice already.
    if (
      modeValid &&
      lineIssues.length === 0 &&
      !invoiceTotalsMatch(inv.totals, computeInvoiceTotals(inv.lines, inv.taxMode))
    ) {
      issues.push({
        path: `invoices[${i}].totals`,
        message: 'totals differ from the ones derived from lines and taxMode',
      });
    }
  }

  // The business-data import is metadata-only. It never inserts
  // attachment rows and ignores any `attachments` key on the envelope.
  // The import job restores
  // attachments (AC-594).

  return issues;
}

/**
 * Collect every envelope reference site whose user-id field must resolve
 * against `envelope.users`. Null / missing audit-field values are skipped
 * — they carry no reference, per AC-593.
 * `project_workers[].userId` is non-nullable by schema so it is always a
 * reference. Pure; unit-testable without a DB.
 *
 * Issue #230: with `users` in the envelope, refs resolve internally
 * against `envelope.users[*].id` rather than against the target's `users`
 * table: an override deletes every user the envelope lacks.
 */
function collectEnvelopeUserRefs(envelope: Envelope): MissingUserReference[] {
  const refs: MissingUserReference[] = [];

  for (let i = 0; i < envelope.customers.length; i++) {
    const c = envelope.customers[i]!;
    if (c.createdBy !== null && c.createdBy !== undefined) {
      refs.push({ path: `customers[${i}].createdBy`, userId: c.createdBy });
    }
    if (c.updatedBy !== null && c.updatedBy !== undefined) {
      refs.push({ path: `customers[${i}].updatedBy`, userId: c.updatedBy });
    }
  }

  for (let i = 0; i < envelope.projects.length; i++) {
    const p = envelope.projects[i]!;
    if (p.createdBy !== null && p.createdBy !== undefined) {
      refs.push({ path: `projects[${i}].createdBy`, userId: p.createdBy });
    }
    if (p.updatedBy !== null && p.updatedBy !== undefined) {
      refs.push({ path: `projects[${i}].updatedBy`, userId: p.updatedBy });
    }
  }

  for (let i = 0; i < envelope.project_workers.length; i++) {
    const pw = envelope.project_workers[i]!;
    refs.push({ path: `project_workers[${i}].userId`, userId: pw.userId });
  }

  for (let i = 0; i < envelope.project_messages.length; i++) {
    const m = envelope.project_messages[i]!;
    if (m.createdBy !== null && m.createdBy !== undefined) {
      refs.push({ path: `project_messages[${i}].createdBy`, userId: m.createdBy });
    }
  }

  for (let i = 0; i < envelope.invoices.length; i++) {
    const inv = envelope.invoices[i]!;
    if (inv.createdBy !== null && inv.createdBy !== undefined) {
      refs.push({ path: `invoices[${i}].createdBy`, userId: inv.createdBy });
    }
    if (inv.updatedBy !== null && inv.updatedBy !== undefined) {
      refs.push({ path: `invoices[${i}].updatedBy`, userId: inv.updatedBy });
    }
  }

  for (let i = 0; i < envelope.company_profile.length; i++) {
    const cp = envelope.company_profile[i]!;
    if (cp.updatedBy !== null && cp.updatedBy !== undefined) {
      refs.push({ path: `company_profile[${i}].updatedBy`, userId: cp.updatedBy });
    }
  }

  // Not `users[].createdBy` / `updatedBy`: they carry no FK, and a
  // hard-deleted creator leaves them dangling in a legitimate export
  // (data-model.md §5.8, §6.6).

  return refs;
}

/**
 * From a collected reference list and a set of user ids known to exist
 * within the envelope, compute the `MISSING_USER_REFS` payload. Returns
 * `null` when every reference resolves — callers use that to skip raising
 * the error.
 *
 * `missingUserIds` is deduplicated (insertion-ordered); `references`
 * retains one entry per offending site (duplicates across distinct paths
 * produce distinct entries).
 */
function deriveMissingUserRefsPayload(
  refs: MissingUserReference[],
  presentIds: Set<string>,
): MissingUserRefsPayload | null {
  const offending = refs.filter((r) => !presentIds.has(r.userId));
  if (offending.length === 0) return null;

  const missingIds: string[] = [];
  const seen = new Set<string>();
  for (const r of offending) {
    if (!seen.has(r.userId)) {
      seen.add(r.userId);
      missingIds.push(r.userId);
    }
  }
  return { missingUserIds: missingIds, references: offending };
}

function toUserInsert(u: EnvelopeUser) {
  return {
    id: u.id,
    username: u.username,
    displayName: u.displayName,
    // Hash ships verbatim — already salted/peppered by the user-creation
    // path; this preserves the same bytes (issue #230 threat model note).
    passwordHash: u.passwordHash,
    roles: u.roles,
    email: u.email,
    active: u.active,
    themePreference: u.themePreference,
    pushMuted: u.pushMuted,
    createdAt: new Date(u.createdAt),
    updatedAt: new Date(u.updatedAt),
    lastLoginAt: u.lastLoginAt ? new Date(u.lastLoginAt) : null,
    createdBy: u.createdBy,
    updatedBy: u.updatedBy,
  };
}

function toCompanyProfileInsert(cp: EnvelopeCompanyProfile) {
  return {
    id: cp.id,
    companyName: cp.companyName,
    address: cp.address,
    taxId: cp.taxId,
    ustId: cp.ustId,
    iban: cp.iban,
    accentColor: cp.accentColor,
    footerText: cp.footerText,
    defaultTaxMode: cp.defaultTaxMode,
    updatedAt: new Date(cp.updatedAt),
    updatedBy: cp.updatedBy,
  };
}

function toCustomerInsert(c: EnvelopeCustomer) {
  return {
    id: c.id,
    name: c.name,
    phone: c.phone,
    email: c.email,
    address: c.address,
    ustId: c.ustId,
    notes: c.notes,
    createdAt: new Date(c.createdAt),
    updatedAt: new Date(c.updatedAt),
    createdBy: c.createdBy,
    updatedBy: c.updatedBy,
  };
}

function toProjectInsert(p: EnvelopeProject) {
  return {
    id: p.id,
    number: p.number,
    title: p.title,
    status: p.status,
    statusChangedAt: new Date(p.statusChangedAt),
    customerId: p.customerId,
    siteAddress: p.siteAddress ?? null,
    plannedStart: p.plannedStart ? new Date(p.plannedStart) : null,
    plannedEnd: p.plannedEnd ? new Date(p.plannedEnd) : null,
    estimatedValue: p.estimatedValue,
    notes: p.notes,
    deleted: p.deleted,
    createdAt: new Date(p.createdAt),
    updatedAt: new Date(p.updatedAt),
    createdBy: p.createdBy,
    updatedBy: p.updatedBy,
  };
}

function toAssignmentInsert(pw: EnvelopeAssignment) {
  return { projectId: pw.projectId, userId: pw.userId };
}

function toProjectMessageInsert(m: EnvelopeProjectMessage) {
  return {
    id: m.id,
    projectId: m.projectId,
    text: m.text,
    createdAt: new Date(m.createdAt),
    createdBy: m.createdBy,
  };
}

function toInvoiceInsert(inv: EnvelopeInvoice) {
  return {
    id: inv.id,
    projectId: inv.projectId,
    status: inv.status,
    number: inv.number,
    // `issueDate` / `performanceDate` are DATE columns (calendar dates
    // per §14 UStG, not timestamps); the schema declares `mode: 'date'`
    // so the driver expects a JS `Date` instance whose date components
    // are taken at UTC.
    issueDate: inv.issueDate ? new Date(inv.issueDate) : null,
    performanceDate: inv.performanceDate ? new Date(inv.performanceDate) : null,
    taxMode: inv.taxMode,
    profile: inv.profile,
    issuer: inv.issuer,
    recipient: inv.recipient,
    lines: inv.lines,
    totals: inv.totals,
    cancellationOf: inv.cancellationOf,
    cancellationReason: inv.cancellationReason,
    renderedPdfBinaryDescriptorId: inv.renderedPdfBinaryDescriptorId,
    createdAt: new Date(inv.createdAt),
    updatedAt: new Date(inv.updatedAt),
    createdBy: inv.createdBy,
    updatedBy: inv.updatedBy,
  };
}

function toInvoiceSequenceInsert(seq: EnvelopeInvoiceSequence) {
  return {
    year: seq.year,
    kind: seq.kind,
    nextValue: seq.nextValue,
    updatedAt: new Date(seq.updatedAt),
  };
}

/**
 * AC-367: an override import must not drop an issued or cancelled invoice
 * — it is a retained record whose number reached a customer (GoBD, §147
 * AO). Drafts carry no number and may go.
 * Matching on `(id, number)` also rejects an envelope from another
 * instance that reuses a number for a different document.
 *
 * The read takes the wipe's ACCESS EXCLUSIVE lock early (`lockNumberedInvoices`).
 */
async function assertKeepsNumberedInvoices(
  tx: TransactionalDatabase,
  envelopeInvoices: EnvelopeInvoice[],
): Promise<void> {
  const target = await lockNumberedInvoices(tx);
  const carried = new Set(envelopeInvoices.map((inv) => `${inv.id}|${inv.number}`));
  if (target.some((row) => !carried.has(`${row.id}|${row.number}`))) {
    throw importDropsIssuedInvoices();
  }
}

/**
 * AC-369: `invoice_sequence` is a high-water mark — an override never
 * lowers it. Per `(year, kind)` the higher value wins; a target key the
 * envelope lacks survives the wipe. A target counter ahead of its highest
 * stored number carries numbers a DR restore lost (data-model.md §6.13).
 */
function mergeSequence(
  target: InvoiceSequenceRow[],
  envelope: InvoiceSequenceRow[],
): InvoiceSequenceRow[] {
  const merged = new Map(target.map((row) => [`${row.year}|${row.kind}`, row]));
  for (const row of envelope) {
    const kept = merged.get(`${row.year}|${row.kind}`);
    if (!kept || row.nextValue > kept.nextValue) merged.set(`${row.year}|${row.kind}`, row);
  }
  return [...merged.values()];
}

export class ImportService {
  /**
   * The optional `storage` client is required only for the override
   * path — `import()` throws if a non-empty target is wiped without one.
   * Empty-target imports (the seed path) construct without it.
   */
  constructor(
    private db: Database,
    private storage: AttachmentStorageClient | null = null,
  ) {}

  /**
   * Whether the importable target carries any data — the EXISTS probe
   * `import()` runs, exposed for the import JOB's create-time
   * destructive guard (AC-591). `users` and `company_profile`
   * are excluded (they always carry the bootstrap admin + the baseline-seeded
   * singleton), so a fresh install reads as empty (issue #230).
   */
  async isTargetNonEmpty(): Promise<boolean> {
    return (await findRestoreTargetPresence(this.db)).present;
  }

  /**
   * Resolve which of `ids` are present in `envelope.users`.
   *
   * Issue #230: refs (`createdBy`, `updatedBy`, `project_workers.userId`,
   * etc.) resolve strictly against the envelope's user set: an override
   * deletes every other user.
   * A ref absent from `envelope.users` is a hand-edited or partial
   * envelope and surfaces MISSING_USER_REFS.
   */
  private resolvePresentUserIds(envelope: Envelope, ids: string[]): Set<string> {
    if (ids.length === 0) return new Set();
    const envelopeIds = new Set(envelope.users.map((u) => u.id));
    return new Set(ids.filter((id) => envelopeIds.has(id)));
  }

  /**
   * `caller` carries the operator's auth identity, recorded on the attempt
   * log (`callerUserId`) for the forensic trail.
   *
   * Pass `null` only when the caller has no operator identity — the
   * seed path is the sole legitimate user (it runs at boot, before any
   * session exists). Empty-target imports without override never invalidate
   * the session, so the `null` caller is harmless on the seed branch.
   */
  async import(
    envelope: Envelope,
    opts: ImportOptions,
    log?: ServiceLogger,
    caller?: AuthUser | null,
  ): Promise<ImportResult> {
    // First: another version's envelope lacks fields read below.
    if (envelope.schema_version !== SCHEMA_VERSION) {
      throw schemaVersionMismatch(SCHEMA_VERSION, envelope.schema_version);
    }

    // Forensic trail for failed attempts. The success-case audit row at the
    // end of the commit transaction rolls back on any mid-tx throw (FK
    // violation, OOM, confirmation-phrase mismatch, etc.), so a series of
    // failed attempts would otherwise be invisible. The server log lives
    // outside the tx and survives the rollback.
    const batchId = randomUUID();
    log?.info(
      {
        batchId,
        override: opts.override === true,
        callerUserId: caller?.id ?? null,
        plannedCounts: {
          users: envelope.users.length,
          company_profile: envelope.company_profile.length,
          customers: envelope.customers.length,
          projects: envelope.projects.length,
          project_workers: envelope.project_workers.length,
          project_messages: envelope.project_messages.length,
          invoices: envelope.invoices.length,
          invoice_sequence: envelope.invoice_sequence.length,
        },
      },
      'data_import.attempt.start',
    );

    const validationIssues = validateEnvelope(envelope);
    const userRefs = collectEnvelopeUserRefs(envelope);
    const uniqueReferencedIds = Array.from(new Set(userRefs.map((r) => r.userId)));

    // Commit-path ordering. Intra-envelope integrity is reported
    // first; the missing-user check runs only on an intra-consistent
    // envelope. Never both codes in one response.
    if (validationIssues.length > 0) {
      throw validationError(STRINGS.errors.invalidInput, validationIssues);
    }

    const presentUserIds = this.resolvePresentUserIds(envelope, uniqueReferencedIds);
    const missingUserPayload = deriveMissingUserRefsPayload(userRefs, presentUserIds);
    if (missingUserPayload !== null) {
      throw missingUserRefs(missingUserPayload);
    }

    // Pre-map before opening the tx — pure transformation, no reason to hold
    // a write lock while building the row objects. Issue #163: attachment
    // rows are NOT inserted here; the import job restores them (AC-594).
    const userRows = envelope.users.map(toUserInsert);
    const companyProfileRows = envelope.company_profile.map(toCompanyProfileInsert);
    const customerRows = envelope.customers.map(toCustomerInsert);
    const projectRows = envelope.projects.map(toProjectInsert);
    const assignmentRows = envelope.project_workers.map(toAssignmentInsert);
    const messageRows = envelope.project_messages.map(toProjectMessageInsert);
    const invoiceSequenceRows = envelope.invoice_sequence.map(toInvoiceSequenceInsert);
    let sequenceRowsToInsert: InvoiceSequenceRow[] = invoiceSequenceRows;

    // Invoice two-pass: insert originals (cancellationOf IS NULL) first,
    // then Stornos (cancellationOf !== null). The envelope arrives ordered
    // by the exporter, but a hand-edited envelope may reorder — we
    // re-slice here defensively so the self-FK is satisfied regardless
    // of input order. Two separate `insert().values()` calls.
    const invoiceOriginals = envelope.invoices
      .filter((inv) => inv.cancellationOf === null)
      .map(toInvoiceInsert);
    const invoiceStornos = envelope.invoices
      .filter((inv) => inv.cancellationOf !== null)
      .map(toInvoiceInsert);

    let keysToHide: Array<{ originalKey: string; thumbKey: string | null }> = [];
    let sessionInvalidated = false;

    await this.db.transaction(async (tx) => {
      // ADR-0021: the restore writes the audited tables without per-row audit.
      const restoreTx = exemptFromAudit(tx, 'restore');
      // VPN-first deployment (ADR-0008) rules out concurrent restores in
      // practice, so the default READ COMMITTED isolation is sufficient —
      // TRUNCATE takes ACCESS EXCLUSIVE anyway.
      //
      // `usersExisted` is sampled separately because the session-invalidation
      // flag (AC-597) is keyed on pre-wipe `users` presence: without users
      // there was no session to end.
      const { present: hasExisting, usersExisted } = await findRestoreTargetPresence(tx);

      if (hasExisting && !opts.override) {
        throw targetNotEmpty();
      }

      // AC-592: destructive path (override into a non-empty target) demands
      // a typed confirmation phrase in the request body. The shared
      // `restorePhraseMatches` predicate keeps this check identical to the
      // client-side UX gate. The empty-target path never reaches here.
      if (opts.override && hasExisting) {
        const typed = opts.confirmationPhrase;
        if (typeof typed !== 'string' || !restorePhraseMatches(typed)) {
          throw restoreConfirmationMismatch();
        }
        if (this.storage === null || log === undefined) {
          // The override path mutates storage state too — refuse it on
          // a service constructed without those collaborators rather
          // than silently leak the prior bytes. Empty-target callers
          // (e.g. the seed) never reach this branch.
          throw new Error('ImportService.import: override path requires storage + logger');
        }
        await assertKeepsNumberedInvoices(tx, envelope.invoices);
      }

      if (opts.override) {
        // AC-369: read the target counters before the wipe clears them.
        sequenceRowsToInsert = mergeSequence(await findInvoiceSequences(tx), invoiceSequenceRows);
        // AC-594 / issue #230: the wipe is unconditional under override
        // and covers the expanded set, including `sessions` — every active
        // session goes, the operator's too (see `sessionInvalidated`).
        //
        // The storage objects backing the wiped attachment rows are NOT
        // cleaned up by either reaper: the pending-orphan reaper only
        // sweeps `status='pending'` rows past TTL, and the bucket
        // lifecycle rule reaps noncurrent versions only — a TRUNCATE
        // without a hide call leaves the prior bytes as the *current*
        // version of an unreferenced key, which lifecycle never reaches
        // (issue #163 follow-up). Capture the keys before the wipe so
        // the post-commit hide demotes them to noncurrent and the
        // existing lifecycle policy reaps them on its own clock.
        keysToHide = await listAllKeys(tx);
        await wipeBusinessData(
          restoreTx,
          userRows.map((u) => u.id),
        );
        sessionInvalidated = usersExisted;
      }

      await insertBusinessData(restoreTx, {
        users: userRows,
        companyProfile: companyProfileRows,
        customers: customerRows,
        projects: projectRows,
        projectWorkers: assignmentRows,
        projectMessages: messageRows,
        invoiceSequence: sequenceRowsToInsert,
        invoiceOriginals,
        invoiceStornos,
      });

      // Single import-audit row. A business-data import is a deployment-level
      // event, not an event attributed to any one entity — the prior
      // per-slot rows (one each for users / customers / projects / ...)
      // wrote misattributed activity-feed entries like "user X.displayName
      // — import_restored" because the audit row's `entity_type=user`
      // + `entity_id=<first-imported-user.id>` was rendered as a
      // user-row event. Collapsing to a single row with
      // `entity_type='data_import'` + a synthetic batch UUID for
      // `entity_id` removes that misattribution: the activity feed sees
      // one row per import, labelled "Import: <N> Datensätze", with the
      // per-slot count map in the payload for forensic detail.
      //
      // The row is written inside the outer transaction so the audit +
      // writes commit together (parity with ADR-0021). The
      // `actorKind='system'` + `actorReason='data_import'` shape matches
      // the existing bootstrap pattern (`bootstrap.ts`); the row stays
      // findable via `(actor_kind='system', action='import_restored')`.
      // The reason string is the entity_type literal — NOT a permission
      // key like the older `'data:export'` / `'data:restore'`; no
      // `data:import` permission exists, and using a colon-shape here
      // misleads readers into expecting one.
      //
      // `attachments` is included in `counts` with value 0 for shape
      // uniformity — the text leg never inserts attachment rows;
      // per-attachment audit on the binary-leg restore is the existing
      // `attachment:add` flow.
      //
      // `correlationId` is null — the route layer doesn't thread the
      // Fastify request id through the ImportService constructor (would
      // require a signature change for a system-actor side effect). The
      // synthetic `entityId` IS the import batch identifier.
      const counts = {
        users: userRows.length,
        company_profile: companyProfileRows.length,
        customers: customerRows.length,
        projects: projectRows.length,
        project_workers: assignmentRows.length,
        project_messages: messageRows.length,
        invoices: invoiceOriginals.length + invoiceStornos.length,
        invoice_sequence: invoiceSequenceRows.length,
        attachments: 0,
      };
      const totalRecords = Object.values(counts).reduce((sum, n) => sum + n, 0);
      // The server-side import JOB suppresses this row (`writeAuditRow:false`)
      // so it can write the single terminal `data_import` audit row itself after
      // attachment rows are inserted — giving the job sole audit ownership (AC-332).
      // A direct `ImportService` call (e.g. the seed) leaves `writeAuditRow` undefined (defaults true).
      if (opts.writeAuditRow !== false) {
        await insertAuditEntry(tx, {
          actorKind: 'system',
          actorId: null,
          actorReason: 'data_import',
          entityType: 'data_import',
          entityId: batchId,
          // German operator-facing label; the activity feed renders it
          // verbatim (data-model.md §5.10). Concrete row count gives the
          // operator something useful, not a UUID.
          entityLabel: `Import: ${totalRecords} Datensätze`,
          action: 'import_restored',
          payload: { counts },
          ancestorEntityType: null,
          ancestorEntityId: null,
          correlationId: null,
        });
      } // end writeAuditRow guard
    });

    // Post-commit project-list invalidation (AC-833). Both branches write
    // project rows: override TRUNCATEs and re-inserts (replacing the
    // corpus); empty-target inserts into empty tables (establishing the
    // corpus). One coarse signal is sufficient for every consumer to
    // refetch.
    emitProjectChanged();

    // Post-commit storage cleanup. A failure here does not abort the
    // import — the rows are already gone; orphaned keys are logged
    // and the periodic bucket-orphan sweep collects them (#169).
    // Doing this outside the tx avoids coupling a non-transactional
    // side effect to the SQL commit: a rollback after a successful
    // hide cannot be undone.
    if (keysToHide.length > 0 && this.storage !== null && log !== undefined) {
      await bestEffortHideStorageKeys(this.storage, keysToHide, log);
    }

    return {
      schema_version: SCHEMA_VERSION,
      summary: {
        users: envelope.users.length,
        company_profile: envelope.company_profile.length,
        customers: envelope.customers.length,
        projects: envelope.projects.length,
        project_workers: envelope.project_workers.length,
        project_messages: envelope.project_messages.length,
        invoices: envelope.invoices.length,
        invoice_sequence: envelope.invoice_sequence.length,
      },
      sessionInvalidated,
    };
  }
}
