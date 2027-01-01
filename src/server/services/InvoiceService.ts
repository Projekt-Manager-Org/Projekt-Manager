/**
 * Invoice service — slim orchestrator. Owns list / get + draft CRUD;
 * delegates issuance, cancellation and PDF download to focused sibling
 * services (`InvoiceIssueService`, `InvoiceCancelService`,
 * `InvoiceBinaryService`).
 *
 * Architectural rationale: ADR-0026.
 * Entity: data-model.md §5.15 (Invoice), §5.16 (Sequence), §5.17 (Profile).
 * Wire contract: the generated `docs/api/openapi.json`.
 * Verification: verification.md §15.30.
 *
 * Every mutation rides the single-write `mutate()` / `mutateInTx()`
 * path (ADR-0021). The issuance / cancellation atoms live in their
 * own services; the orchestrator handles permission / scope triage
 * for read-side surfaces and forwards the rest verbatim.
 */

import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Database } from '../db/connection.js';
import { getCustomerRowForShare } from '../repositories/customer.js';
import type { AuthUser } from '../middleware/auth.js';
import type { ServiceLogger } from './Logger.js';
import { mutate } from './mutate.js';
import { projectAuditLabel } from '../../domain/audit.js';
import { getProjectRowById } from '../repositories/project.js';
import {
  computeInvoiceTotals,
  deriveInvoiceLine,
  invalidInputLineFields,
  taxRatesFor,
  invoiceTotalsAreFinite,
  TAX_MODES,
  type Invoice,
  type InvoiceDeduction,
  type InvoiceDeductionInput,
  type InvoiceLine,
  type InvoiceLineInput,
  type InvoiceTotals,
  type InvoiceIssuerSnapshot,
  type InvoiceRecipientSnapshot,
  type TaxMode,
  type InvoiceProfile,
  type InvoiceType,
} from '../../domain/invoice.js';
import {
  toInvoiceResponse,
  listInvoices as listInvoicesRepo,
  listInvoiceYears as listInvoiceYearsRepo,
  getInvoice as getInvoiceRepo,
  getInvoiceRowForMutation,
  getInvoiceRowById,
  insertInvoiceDraft,
  updateInvoiceDraft,
  deleteInvoiceDraft,
  type ListInvoicesOpts,
} from '../repositories/invoice-read.js';
import { CompanyProfileService } from './CompanyProfileService.js';
import {
  notFound,
  notPermitted,
  validationError,
  invoiceFrozen,
  versionConflict,
} from '../errors.js';
import { STRINGS } from '../../config/strings.js';
import type { AuditFields } from '../../config/auditFieldLabels.js';
import { isOutOfScope } from '../repositories/scope.js';
import { emitInvoiceChanged } from '../sse/emitters.js';
import { InvoiceBinaryService, type InvoiceBinaryDeps } from './InvoiceBinaryService.js';
import { InvoiceIssueService } from './InvoiceIssueService.js';
import { InvoiceTurns } from './InvoiceTurns.js';
import {
  InvoiceCancelService,
  type CancelInput,
  type CancelResult,
} from './InvoiceCancelService.js';
import { createStorageClientFromEnv } from '../storage/fromEnv.js';
import { getEnv } from '../config/env.js';
import { DB_CONSTRAINTS } from '../db/constraints.js';
import { createIdempotent, invoiceDraftMatches } from './idempotency.js';
import { resolveDeductions } from './invoiceDeductions.js';
import { getInvoiceObjectLockDays } from '../config/index.js';

/** Re-export the read-side opts shape so routes don't import the repo. */
export type { ListInvoicesOpts };
/** Re-export the binary-deps shape so routes can build it. */
export type { InvoiceBinaryDeps };
/** Re-export the cancel result so routes don't reach into the sibling service. */
export type { CancelResult };

/**
 * Parse an ISO-8601 `YYYY-MM-DD` date with calendar validity. The route
 * regex only enforces structural shape (`^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$`),
 * which admits e.g. `2026-02-30`. Passing such a string to `new Date()`
 * silently normalizes to `2026-03-02`; the shifted value would land in
 * the immutable issued snapshot, `factur-x.xml`, and the rendered PDF —
 * a §147 AO / GoBD data-integrity defect. Round-trip via `Date.UTC` and
 * reject any input whose Y/M/D parts don't equal the constructed Date's
 * Y/M/D parts.
 */
function parseCalendarDate(input: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input);
  if (!match) throw validationError(STRINGS.errors.invalidInput);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw validationError(STRINGS.errors.invalidInput);
  }
  return date;
}

/** Validate every line's shape, then derive its `lineTotal` (AC-685). */
function deriveInvoiceLines(lines: InvoiceLineInput[]): InvoiceLine[] {
  if (!Array.isArray(lines)) {
    throw validationError(STRINGS.errors.invalidInput);
  }
  if (lines.some((line) => invalidInputLineFields(line).length > 0)) {
    throw validationError(STRINGS.errors.invalidInput);
  }
  const derived = lines.map(deriveInvoiceLine);
  // An overflowing product would persist as JSONB `null`.
  if (derived.some((l) => !Number.isFinite(l.lineTotal))) {
    throw validationError(STRINGS.errors.invalidInput);
  }
  return derived;
}

/** Reject a line rate the draft's tax mode does not allow (AC-686). */
function assertLineRatesFor(lines: InvoiceLine[], mode: TaxMode): void {
  const rates = taxRatesFor(mode);
  if (lines.some((line) => !rates.includes(line.taxRate))) {
    throw validationError(STRINGS.errors.invalidInput);
  }
}

/** Re-derive `totals` (AC-685, AC-935); an amount that overflows a double is rejected (AC-686). */
function deriveTotals(
  lines: InvoiceLine[],
  mode: TaxMode,
  deductions: InvoiceDeduction[],
): InvoiceTotals {
  const totals = computeInvoiceTotals(lines, mode, deductions);
  if (!invoiceTotalsAreFinite(totals)) throw validationError(STRINGS.errors.invalidInput);
  return totals;
}

export interface CreateDraftInput {
  /** Client-supplied, so a retry after a lost response replays (AC-811). */
  id?: string;
  projectId: string;
  /** Default: a final invoice. */
  type?: InvoiceType;
  lines?: InvoiceLineInput[];
  deductions?: InvoiceDeductionInput[];
  recipient?: Partial<InvoiceRecipientSnapshot>;
  taxMode?: TaxMode;
  performanceDate?: string | null;
}

export interface UpdateDraftInput {
  lines?: InvoiceLineInput[];
  /** One left out keeps its stored amount (AC-934). */
  deductions?: InvoiceDeductionInput[];
  recipient?: InvoiceRecipientSnapshot;
  taxMode?: TaxMode;
  performanceDate?: string | null;
}

export class InvoiceService {
  private readonly turns = new InvoiceTurns();

  constructor(
    private db: Database,
    private issue: InvoiceIssueService,
    private cancel_: InvoiceCancelService,
    private binary: InvoiceBinaryService,
  ) {}

  // -------------------------------------------------------------------
  // List + Get
  // -------------------------------------------------------------------

  /**
   * List visible invoices. Readers without `invoice:read` are
   * rejected upstream at the route layer; the repository predicate
   * still returns `[]` for a worker as a backstop.
   */
  async list(caller: AuthUser, opts: ListInvoicesOpts = {}) {
    return listInvoicesRepo(this.db, caller, opts);
  }

  /**
   * Distinct years that appear in `issueDate` across the caller's
   * visible invoices. Drives the year-filter dropdown on
   * `/rechnungen` — independent of the active filter so picking
   * year=N does not collapse the dropdown to just N.
   */
  async listYears(caller: AuthUser): Promise<number[]> {
    return listInvoiceYearsRepo(this.db, caller);
  }

  /**
   * Three-way result: row → 200 / OUT_OF_SCOPE → 403 / null → 404.
   */
  async get(caller: AuthUser, id: string): Promise<Invoice> {
    const result = await getInvoiceRepo(this.db, caller, id);
    if (result === null) throw notFound(STRINGS.entities.invoice);
    if (isOutOfScope(result)) throw notPermitted();
    return result;
  }

  // -------------------------------------------------------------------
  // PDF download (delegates after orchestrator-side permission triage)
  // -------------------------------------------------------------------

  /**
   * Resolve the rendered PDF for an issued / cancelled invoice and
   * return the plaintext bytes plus the suggested filename.
   *
   * The orchestrator does the `get()` triage here so permission / scope
   * stay in the orchestration layer. The binary service then applies
   * the draft `INVOICE_NOT_ISSUED` rejection and performs the
   * descriptor lookup + decrypt.
   */
  async downloadPdf(
    caller: AuthUser,
    id: string,
  ): Promise<{ bytes: Uint8Array; filename: string }> {
    const invoice = await this.get(caller, id);
    return this.binary.downloadPdf(invoice);
  }

  /**
   * Resolve PDF bytes for an already-loaded invoice. Used by the bulk
   * export path (`resolveExportInvoices` runs the scope / draft triage
   * once; per-entry PDF fetches reuse the resolved row to avoid an N+1
   * round-trip back to `get()`).
   */
  async downloadPdfBytesForInvoice(
    invoice: Invoice,
  ): Promise<{ bytes: Uint8Array; filename: string }> {
    return this.binary.downloadPdf(invoice);
  }

  // -------------------------------------------------------------------
  // Draft CRUD
  // -------------------------------------------------------------------

  /**
   * Create a draft invoice scoped to a project. Pre-fills `taxMode`
   * from the live `company_profile.defaultTaxMode` and `recipient`
   * from the project's customer (live row; the actual snapshot is
   * taken at issuance — AC-691).
   *
   * Rejected on an archived project (AC-826) — 404 NOT_FOUND.
   *
   * TOCTOU safety: the project + customer lookups run INSIDE the
   * `mutate()` transaction body, the customer read under a share lock
   * (AC-545). A concurrent archive committed between
   * route entry and the audit transaction's start is observed by the
   * in-tx lookup and rejected — closing the M2 race window. Mirrors
   * `CustomerService.deleteCustomer`, which moved its
   * active-project / invoice-retention guards inside the tx for the
   * same reason.
   *
   * The `company_profile.defaultTaxMode` read remains outside the tx:
   * the resolved `taxMode` is what the draft carries until issuance,
   * and a profile mutation racing the draft is benign — the issuance
   * path re-reads the profile inside its own transaction and is the
   * load-bearing snapshot point (AC-691).
   */
  async createDraft(
    { type = 'final', deductions = [], ...fields }: CreateDraftInput,
    userId: string,
    log: ServiceLogger,
    correlationId?: string | null,
  ): Promise<Invoice> {
    const input = { ...fields, type, deductions };
    const lines = deriveInvoiceLines(input.lines ?? []);

    if (input.taxMode !== undefined && !TAX_MODES.includes(input.taxMode)) {
      throw validationError(STRINGS.errors.invalidInput);
    }
    const performanceDate = input.performanceDate ? parseCalendarDate(input.performanceDate) : null;
    const insert = (id: string) =>
      this.insertDraft(input, lines, performanceDate, id, userId, log, correlationId);

    const clientId = input.id;
    if (clientId === undefined) return insert(crypto.randomUUID());
    // A retry after a lost response replays the stored draft (AC-811, AC-127).
    return createIdempotent({
      preSelectRow: () => getInvoiceRowById(this.db, clientId),
      replayFromRow: async ({ invoice, projectArchived }) => {
        if (!invoiceDraftMatches({ ...input, lines, performanceDate }, invoice)) return null;
        log.info({ invoiceId: clientId }, 'invoice_draft_create_replayed');
        return toInvoiceResponse(invoice, projectArchived);
      },
      insert: () => insert(clientId),
      isIdRaceConstraint: (c) => c === DB_CONSTRAINTS.invoices.pkey || c === null,
      // Invoices have no other unique key a draft insert can hit.
      onNonIdRaceConstraint: (err) => {
        throw err;
      },
    });
  }

  private async insertDraft(
    input: CreateDraftInput & Required<Pick<CreateDraftInput, 'type' | 'deductions'>>,
    lines: InvoiceLine[],
    performanceDate: Date | null,
    id: string,
    userId: string,
    log: ServiceLogger,
    correlationId?: string | null,
  ): Promise<Invoice> {
    const profileService = new CompanyProfileService(this.db);
    const profile = await profileService.get();

    // Issuer block on a draft row carries empty placeholders — the
    // snapshot freezes at issuance, not at draft create (data-model.md
    // §5.17 design note "Snapshot at issuance, not at draft creation").
    const placeholderIssuer: InvoiceIssuerSnapshot = {
      companyName: '',
      address: { street: '', zip: '', city: '' },
      taxId: '',
    };

    const profileLiteral: InvoiceProfile = 'zugferd-en16931';

    const created = await mutate(
      this.db,
      { actorKind: 'user', actorId: userId, correlationId: correlationId ?? null },
      {
        entityType: 'invoice',
        action: 'create',
        run: async (tx) => {
          // Project lookup INSIDE the tx (AC-826). An archive committed
          // before this read is visible here and triggers the 404; one
          // committed after it goes unseen and the INSERT proceeds
          // against the row as read.
          const project = await getProjectRowById(tx, input.projectId);
          // AC-826: archived project → 404.
          if (!project || project.deleted) {
            throw notFound(STRINGS.entities.project);
          }

          // Shared lock: a draft committed behind a running customer edit
          // would be invisible to that edit's correction (AC-545).
          const customer = await getCustomerRowForShare(tx, project.customerId);

          const taxMode: TaxMode = input.taxMode ?? profile.defaultTaxMode;

          // Build the draft's recipient: the live customer's fields are
          // the baseline; any field present in `input.recipient`
          // overrides.
          const customerRecipient: InvoiceRecipientSnapshot = customer
            ? {
                name: customer.name,
                address: customer.address ?? null,
                ustId: customer.ustId ?? null,
              }
            : { name: '', address: null, ustId: null };

          const recipient: InvoiceRecipientSnapshot = input.recipient
            ? {
                name:
                  input.recipient.name !== undefined
                    ? input.recipient.name
                    : customerRecipient.name,
                address:
                  input.recipient.address !== undefined
                    ? input.recipient.address
                    : customerRecipient.address,
                ustId:
                  input.recipient.ustId !== undefined
                    ? input.recipient.ustId
                    : customerRecipient.ustId,
              }
            : customerRecipient;

          assertLineRatesFor(lines, taxMode);
          const deductions = await resolveDeductions(
            tx,
            input.projectId,
            input.type,
            input.deductions,
          );
          const totals = deriveTotals(lines, taxMode, deductions);

          const row = await insertInvoiceDraft(tx, {
            id,
            projectId: input.projectId,
            type: input.type,
            performanceDate,
            taxMode,
            profile: profileLiteral,
            issuer: placeholderIssuer,
            recipient,
            lines,
            deductions,
            totals,
            createdBy: userId,
            updatedBy: userId,
          });
          return {
            entityId: row.id,
            entityLabel: null,
            value: row,
            before: {},
            after: {
              projectId: row.projectId,
              status: row.status,
              type: row.type,
              taxMode: row.taxMode,
              profile: row.profile,
              recipient: row.recipient,
              lines: row.lines,
              deductions: row.deductions,
              totals: row.totals,
            },
            // Ancestor link: every invoice mutation surfaces under the
            // project's activity feed (ADR-0026 §Audit and realtime).
            ancestorEntityType: 'project',
            ancestorEntityId: input.projectId,
            ancestorEntityLabel: projectAuditLabel(project),
          };
        },
      },
    );
    log.info({ invoiceId: created.id, projectId: input.projectId }, 'invoice_draft_created');
    emitInvoiceChanged();
    return toInvoiceResponse(created, false);
  }

  /**
   * PATCH a draft row. Rejected with `INVOICE_FROZEN` (422) if the
   * row's status is not `'draft'`. Server re-derives `totals` from the
   * post-patch lines, tax mode and deductions on every successful PATCH (AC-685).
   */
  async updateDraft(
    id: string,
    expectedVersion: number,
    input: UpdateDraftInput,
    userId: string,
    log: ServiceLogger,
    correlationId?: string | null,
  ): Promise<Invoice> {
    if (input.taxMode !== undefined && !TAX_MODES.includes(input.taxMode)) {
      throw validationError(STRINGS.errors.invalidInput);
    }
    const inputLines = input.lines !== undefined ? deriveInvoiceLines(input.lines) : undefined;

    const updated = await mutate(
      this.db,
      { actorKind: 'user', actorId: userId, correlationId: correlationId ?? null },
      {
        entityType: 'invoice',
        action: 'update',
        run: async (tx) => {
          const before = await getInvoiceRowForMutation(tx, id);
          if (!before) throw notFound(STRINGS.entities.invoice);
          if (before.status !== 'draft') throw invoiceFrozen();
          if (before.version !== expectedVersion) throw versionConflict();

          const nextTaxMode: TaxMode = (input.taxMode ?? before.taxMode) as TaxMode;
          const nextLines: InvoiceLine[] = inputLines ?? (before.lines as InvoiceLine[]);
          assertLineRatesFor(nextLines, nextTaxMode);
          const beforeDeductions = before.deductions as InvoiceDeduction[];
          const nextDeductions = await resolveDeductions(
            tx,
            before.projectId,
            before.type as InvoiceType,
            input.deductions ?? [],
            beforeDeductions,
          );
          const nextTotals = deriveTotals(nextLines, nextTaxMode, nextDeductions);
          const nextPerformanceDate =
            'performanceDate' in input
              ? input.performanceDate
                ? parseCalendarDate(input.performanceDate)
                : null
              : before.performanceDate;

          // Build the per-PATCH recipient: omitted fields unchanged.
          let nextRecipient: InvoiceRecipientSnapshot =
            before.recipient as InvoiceRecipientSnapshot;
          if (input.recipient !== undefined) {
            nextRecipient = {
              name: input.recipient.name !== undefined ? input.recipient.name : nextRecipient.name,
              address:
                input.recipient.address !== undefined
                  ? input.recipient.address
                  : (nextRecipient.address ?? null),
              ustId:
                input.recipient.ustId !== undefined
                  ? input.recipient.ustId
                  : (nextRecipient.ustId ?? null),
            };
          }

          const row = await updateInvoiceDraft(tx, id, {
            taxMode: nextTaxMode,
            lines: nextLines,
            deductions: nextDeductions,
            totals: nextTotals,
            recipient: nextRecipient,
            performanceDate: nextPerformanceDate,
            updatedBy: userId,
          });

          // Capture only the changed fields in the audit payload —
          // matches the §5.10 "changed fields only" rule.
          const beforeFields: AuditFields = {};
          const afterFields: AuditFields = {};
          if (input.taxMode !== undefined && before.taxMode !== input.taxMode) {
            beforeFields.taxMode = before.taxMode;
            afterFields.taxMode = input.taxMode;
          }
          if (input.lines !== undefined) {
            beforeFields.lines = before.lines;
            afterFields.lines = nextLines;
          }
          const deductionsChanged = !isDeepStrictEqual(beforeDeductions, nextDeductions);
          if (deductionsChanged) {
            beforeFields.deductions = beforeDeductions;
            afterFields.deductions = nextDeductions;
          }
          if (input.lines !== undefined || deductionsChanged) {
            beforeFields.totals = before.totals;
            afterFields.totals = nextTotals;
          }
          if (input.recipient !== undefined) {
            beforeFields.recipient = before.recipient;
            afterFields.recipient = nextRecipient;
          }
          if ('performanceDate' in input) {
            beforeFields.performanceDate = before.performanceDate;
            afterFields.performanceDate = nextPerformanceDate;
          }

          // Project row is needed for the ancestor label. Read inside
          // the tx so the audit row's label reflects the same snapshot
          // as the invoice update; the project FK guarantees existence.
          const projectRow = await getProjectRowById(tx, row.projectId);
          if (!projectRow) {
            // FK guarantee — should be unreachable. Defensive throw so
            // the inconsistency surfaces loudly rather than landing a
            // half-formed audit row.
            throw new Error(`updateDraft: project ${row.projectId} missing for invoice ${id}`);
          }
          return {
            entityId: id,
            entityLabel: null,
            value: row,
            before: beforeFields,
            after: afterFields,
            ancestorEntityType: 'project',
            ancestorEntityId: row.projectId,
            ancestorEntityLabel: projectAuditLabel(projectRow),
          };
        },
      },
    );
    log.info({ invoiceId: id }, 'invoice_draft_updated');
    emitInvoiceChanged();
    return toInvoiceResponse(updated, false);
  }

  /**
   * Hard-delete a draft. Rejected with `INVOICE_FROZEN` (422) for any
   * non-draft row (AC-709). Audit `action='invoice:delete'`;
   * its ancestor link is the parent project.
   */
  async deleteDraft(
    id: string,
    expectedVersion: number,
    userId: string,
    log: ServiceLogger,
    correlationId?: string | null,
  ): Promise<void> {
    await mutate(
      this.db,
      { actorKind: 'user', actorId: userId, correlationId: correlationId ?? null },
      {
        entityType: 'invoice',
        action: 'invoice:delete',
        run: async (tx) => {
          const before = await getInvoiceRowForMutation(tx, id);
          if (!before) throw notFound(STRINGS.entities.invoice);
          if (before.status !== 'draft') throw invoiceFrozen();
          if (before.version !== expectedVersion) throw versionConflict();

          // Resolve the ancestor label from the live project row INSIDE
          // the tx — the invoice FK guarantees existence at this point.
          const projectRow = await getProjectRowById(tx, before.projectId);
          if (!projectRow) {
            throw new Error(`deleteDraft: project ${before.projectId} missing for invoice ${id}`);
          }

          await deleteInvoiceDraft(tx, id);

          return {
            entityId: id,
            entityLabel: null,
            value: null,
            before: {
              projectId: before.projectId,
              status: before.status,
              type: before.type,
              taxMode: before.taxMode,
              lines: before.lines,
              deductions: before.deductions,
              totals: before.totals,
            },
            after: {},
            ancestorEntityType: 'project',
            ancestorEntityId: before.projectId,
            ancestorEntityLabel: projectAuditLabel(projectRow),
          };
        },
      },
    );
    log.info({ invoiceId: id }, 'invoice_draft_deleted');
    emitInvoiceChanged();
  }

  // -------------------------------------------------------------------
  // Issue / Cancel — one at a time, otherwise pure delegation
  // -------------------------------------------------------------------

  async issueDraft(
    id: string,
    expectedVersion: number,
    userId: string,
    log: ServiceLogger,
    correlationId?: string | null,
    now: Date = new Date(),
  ): Promise<Invoice> {
    return this.turns.run(() =>
      this.issue.issueDraft(id, expectedVersion, userId, log, correlationId, now),
    );
  }

  async cancel(
    id: string,
    input: CancelInput,
    userId: string,
    log: ServiceLogger,
    correlationId?: string | null,
    now: Date = new Date(),
  ): Promise<CancelResult> {
    return this.turns.run(() => this.cancel_.cancel(id, input, userId, log, correlationId, now));
  }
}

/**
 * Build the `InvoiceBinaryDeps` for the service from validated env.
 * `assertAppServerEnv` enforces presence of STORAGE_* / BINARY_AGE_RECIPIENT
 * at boot (env.ts § app-server presence predicate); BINARY_AGE_IDENTITY_PATH
 * has a schema-level default. If any of these are missing at factory
 * call time we throw — the app should never have started.
 */
function buildInvoiceBinaryDeps(): InvoiceBinaryDeps {
  const env = getEnv();
  if (!env.BINARY_AGE_RECIPIENT || !env.BINARY_AGE_IDENTITY_PATH) {
    throw new Error(
      'Refusing to register invoice routes: BINARY_AGE_RECIPIENT / ' +
        'BINARY_AGE_IDENTITY_PATH are required for invoice binary persistence. ' +
        'assertAppServerEnv should have rejected this configuration at boot — see ' +
        'src/server/config/env.ts.',
    );
  }
  const storage = createStorageClientFromEnv(env);
  return {
    storage,
    binaryAgeRecipient: env.BINARY_AGE_RECIPIENT,
    binaryAgeIdentityPath: env.BINARY_AGE_IDENTITY_PATH,
    invoiceObjectLockDays: getInvoiceObjectLockDays(),
  };
}

/**
 * Build the orchestrator + its three sibling services. Route wiring
 * is one line: `const service = createInvoiceService(db);`.
 *
 * The binary-pipeline deps are resolved from env here so callers don't
 * have to thread STORAGE_* / BINARY_AGE_* through the route layer; the
 * shape is still re-exported as `InvoiceBinaryDeps` for tests that
 * want to construct the service against a fake storage client.
 */
export function createInvoiceService(db: Database): InvoiceService {
  const deps = buildInvoiceBinaryDeps();
  const binary = new InvoiceBinaryService(db, deps);
  const issue = new InvoiceIssueService(db, binary);
  const cancel = new InvoiceCancelService(db, binary);
  return new InvoiceService(db, issue, cancel, binary);
}
