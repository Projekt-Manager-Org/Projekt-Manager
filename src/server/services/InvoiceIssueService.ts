/**
 * Invoice issuance atom — split off `InvoiceService` per C-SIZE.
 *
 * The issuance transaction is the load-bearing primitive. One DB
 * transaction, two audit rows (`mutateInTx()`); numbers match the step
 * comments in `runIssueInsideTx`:
 *
 *   0.   Lock the draft row; state and version checks (data-model.md §6.4).
 *   1–3. Preconditions: lines, performance date and recipient complete,
 *        project in `rechnung_faellig`, company profile complete for
 *        the tax mode — all before any sequence lock is taken.
 *   4.   Allocate the gapless `(year, 'invoice')` number (row lock held
 *        until commit; a rollback returns the value).
 *   5.   Build the issuer snapshot (the recipient is already on the
 *        draft); compute totals.
 *   6.   Render — BEFORE the row turns `issued`, because the
 *        immutability trigger rejects any later UPDATE of an issued
 *        row except the cancel flip.
 *   7.   Persist the encrypted PDF (`InvoiceBinaryService.persistRendered`).
 *   8.   ONE UPDATE: draft → issued, snapshot and descriptor together.
 *   9.   Move the parent project to `abgerechnet` through the standard
 *        transition path — its own `transition:forward` audit row.
 *   Then the `invoice:issue` audit row, and commit. Post-commit: both
 *   rows dispatched, `emitInvoiceChanged()` and `emitProjectChanged()`
 *   (AC-719).
 */

import type { Database, MutatingDatabase } from '../db/connection.js';
import type { ServiceLogger } from './Logger.js';
import { mutateInTx, dispatchAuditRows, type MutateContext } from './mutate.js';
import type { AuditLogRow } from './audit-publisher.js';
import { transitionForwardInTx } from './ProjectTransitionService.js';
import { projectAuditLabel } from '../../domain/audit.js';
import {
  ConcurrentModificationError,
  getProjectForMutation,
  ProjectNotFoundError,
} from '../repositories/project.js';
import type { TransitionResult } from '../repositories/project-transitions.js';
import {
  computeInvoiceTotals,
  invalidStoredLineFields,
  taxRatesFor,
  invoiceTotalsAreFinite,
  type Invoice,
  type InvoiceLine,
  type InvoiceIssuerSnapshot,
  type InvoiceRecipientSnapshot,
  type TaxMode,
} from '../../domain/invoice.js';
import {
  toInvoiceResponse,
  getInvoiceRowForMutation,
  allocateInvoiceNumber,
  applyIssuanceUpdate,
  type InvoiceRow,
} from '../repositories/invoice-read.js';
import { assertCompanyProfileComplete, toCompanyProfileResponse } from './CompanyProfileService.js';
import { InvoiceRenderer, type RenderedInvoice } from './InvoiceRenderer.js';
import {
  notFound,
  validationError,
  invoiceFrozen,
  invoiceProjectState,
  versionConflict,
} from '../errors.js';
import { STRINGS } from '../../config/strings.js';
import { calendarDateDE } from '../../domain/dateFormat.js';
import {
  emitInvoiceChanged,
  emitProjectChanged,
  emitStorageUsageChanged,
} from '../sse/emitters.js';
import { InvoiceBinaryService } from './InvoiceBinaryService.js';

export class InvoiceIssueService {
  private readonly renderer: InvoiceRenderer;
  constructor(
    private db: Database,
    private binary: InvoiceBinaryService,
    renderer?: InvoiceRenderer,
  ) {
    // Injectable so a test can pass a fault-injecting renderer
    // (`FaultyInvoiceRenderer` in `invoices-issue.test.ts`); production
    // uses the default.
    this.renderer = renderer ?? new InvoiceRenderer();
  }

  /**
   * The issuance transaction (AC-689). See module docstring for the
   * step list. Throws structured errors at each pre-condition failure
   * so the route maps to the documented status / code combinations
   * (AC-697).
   *
   * Post-commit emits ONE `invoice_changed`, ONE `project_changed` and
   * ONE `storage_usage_changed` SSE event (AC-719, AC-277, AC-450): a
   * new issued row is visible, the parent project's `status` flipped to
   * `abgerechnet` inside the same transaction, and the PDF counts in the
   * visible storage total.
   */
  async issueDraft(
    id: string,
    expectedVersion: number,
    userId: string,
    log: ServiceLogger,
    correlationId?: string | null,
    // Clock seam — defaults to the wall clock in production. The seed
    // and tests inject a fixed Date to control `issueDate` AND the
    // gapless number-year allocation (both must agree, otherwise a
    // backdated `issueDate` would desync from the `RE-YYYY-NNNN`
    // sequence).
    now: Date = new Date(),
  ): Promise<Invoice> {
    const ctx: MutateContext = {
      actorKind: 'user',
      actorId: userId,
      correlationId: correlationId ?? null,
    };
    // Both audit rows — the project transition and `invoice:issue` —
    // are collected here and dispatched once, after commit.
    const collected: AuditLogRow[] = [];
    const issued = await this.db.transaction(async (tx) => {
      const { value, auditRow } = await mutateInTx(tx, ctx, {
        entityType: 'invoice',
        action: 'invoice:issue',
        run: async (innerTx) =>
          this.runIssueInsideTx(innerTx, ctx, collected, id, expectedVersion, userId, now),
      });
      collected.push(auditRow);
      return value;
    });
    await dispatchAuditRows(collected);
    log.info({ invoiceId: id }, 'invoice_issued');
    emitInvoiceChanged();
    // AC-692: the issuance flipped `projects.status` to
    // `abgerechnet` as part of the same transaction, so the project
    // surfaces must invalidate too. Cancellation deliberately does NOT
    // emit this (AC-704 — the cancel atom does not modify project
    // status).
    emitProjectChanged();
    // AC-450: the rendered PDF counts in the visible total.
    emitStorageUsageChanged();
    return toInvoiceResponse(issued, false);
  }

  /**
   * The body of the issuance atom. Runs inside `mutateInTx()` so the
   * audit rows commit with every other change; the project transition's
   * row is pushed onto `collected`. Splitting it out keeps the
   * step list readable and lets `cancel()` reuse the snapshot/render
   * portion against the Storno's own sequence.
   */
  private async runIssueInsideTx(
    tx: MutatingDatabase,
    ctx: MutateContext,
    collected: AuditLogRow[],
    invoiceId: string,
    expectedVersion: number,
    userId: string,
    now: Date,
  ): Promise<{
    entityId: string;
    entityLabel: string | null;
    value: InvoiceRow;
    before: Record<string, unknown>;
    after: Record<string, unknown>;
    ancestorEntityType: 'project';
    ancestorEntityId: string;
    ancestorEntityLabel: string;
  }> {
    // 0. Lock the draft row of an active project, then state and version
    //    checks (data-model.md §6.4): the issued invoice
    //    is exactly the draft the issuer saw, and no concurrent draft
    //    write commits between this check and step 8.
    const before = await getInvoiceRowForMutation(tx, invoiceId);
    if (!before) throw notFound(STRINGS.entities.invoice);
    if (before.status !== 'draft') throw invoiceFrozen();
    if (before.version !== expectedVersion) throw versionConflict();

    // 1. Pre-condition rejections — each maps to its documented code
    // (AC-697). Order matters: the cheaper checks (no DB
    // round-trip) run first so they don't waste a sequence lock.

    const lines = before.lines as InvoiceLine[];
    if (lines.length === 0) {
      throw validationError(STRINGS.errors.invalidInput, { missingFields: ['lines'] });
    }
    // Writes validate lines; a restored draft or a row written before
    // derivation bypasses them. A stored `lineTotal` mismatch is rejected,
    // not re-derived — the issued invoice is exactly the draft the issuer
    // saw (AC-697).
    const taxMode = before.taxMode as TaxMode;
    for (const [i, line] of lines.entries()) {
      const [field] = invalidStoredLineFields(line, taxRatesFor(taxMode));
      if (field !== undefined) {
        throw validationError(STRINGS.errors.invalidInput, {
          invalidFields: [`lines[${i}].${field}`],
        });
      }
    }
    const totals = computeInvoiceTotals(lines, taxMode);
    if (!invoiceTotalsAreFinite(totals)) {
      throw validationError(STRINGS.errors.invalidInput, { invalidFields: ['totals'] });
    }
    if (!before.performanceDate) {
      throw validationError(STRINGS.errors.invalidInput, { missingFields: ['performanceDate'] });
    }
    const recipient = before.recipient as InvoiceRecipientSnapshot;
    if (!recipient.name || recipient.name.length === 0) {
      throw validationError(STRINGS.errors.invalidInput, { missingFields: ['recipient.name'] });
    }
    if (!recipient.address || !recipient.address.street || recipient.address.street.length === 0) {
      throw validationError(STRINGS.errors.invalidInput, {
        missingFields: ['recipient.address.street'],
      });
    }
    if (!recipient.address.zip || recipient.address.zip.length === 0) {
      throw validationError(STRINGS.errors.invalidInput, {
        missingFields: ['recipient.address.zip'],
      });
    }
    if (!recipient.address.city || recipient.address.city.length === 0) {
      throw validationError(STRINGS.errors.invalidInput, {
        missingFields: ['recipient.address.city'],
      });
    }
    if (taxMode === 'reverse_charge' && (!recipient.ustId || recipient.ustId.length === 0)) {
      throw validationError(STRINGS.errors.invalidInput, { missingFields: ['recipient.ustId'] });
    }

    // 2. Project state precondition — the project must be in
    //    `rechnung_faellig` for the issue to be legal.
    const project = await getProjectForMutation(tx, before.projectId);
    if (!project) throw notFound(STRINGS.entities.project);
    if (project.status !== 'rechnung_faellig') {
      throw invoiceProjectState();
    }

    // 3. Company profile completeness — assertion reads inside the
    //    issuance tx so a concurrent profile mutation cannot
    //    invalidate the snapshot mid-issue. Throws
    //    `companyProfileRequired()` on incomplete state (AC-698).
    //    The throw rolls back the tx before any sequence allocation,
    //    so no number is used (AC-695): validate THEN allocate.
    const companyProfileRow = await assertCompanyProfileComplete(tx);

    // 4. Allocate `number` from the gapless `(year, 'invoice')`
    //    sequence. The row lock survives until commit. The issue date
    //    is the calendar date in Germany at `now` (the clock seam, not
    //    the wall clock); the year comes from it, so `RE-YYYY-NNNN`
    //    agrees with `issueDate` (AC-690).
    const issueDate = calendarDateDE(now);
    const year = Number(issueDate.slice(0, 4));
    const { number } = await allocateInvoiceNumber(tx, year, 'invoice');

    // 5. Build the snapshot blocks (issuer is frozen from the live
    //    profile, recipient already lives on the row). The Storno path
    //    reuses the same snapshot shape.
    const issuer: InvoiceIssuerSnapshot = {
      companyName: companyProfileRow.companyName,
      address: companyProfileRow.address,
      taxId: companyProfileRow.taxId,
      ustId: companyProfileRow.ustId,
      iban: companyProfileRow.iban,
      footerText: companyProfileRow.footerText,
    };

    // 6. Render BEFORE the UPDATE — the persistence-layer immutability
    //    trigger (data-model.md §6.14, baseline migration) blocks every
    //    UPDATE on an issued row except the cancellation-status flip,
    //    so the legacy "UPDATE to issued THEN UPDATE descriptor" two-
    //    step is rejected by Postgres on the second statement.
    //
    //    Why the preview snapshot is hand-rolled rather than fetched
    //    from the DB: the renderer must run BEFORE the UPDATE (the
    //    trigger blocks UPDATE-after-INSERT on issued rows), so there
    //    is no persisted issued row to read at this point. The
    //    snapshot is therefore constructed from the locally-resolved
    //    fields, and it MUST be byte-equal to what step 8's UPDATE
    //    writes — same `issuer`, `recipient`, `lines`, `totals`,
    //    `taxMode`, `profile`, `number`, `issueDate` — so the rendered
    //    bytes match the eventually-persisted row exactly. A throw
    //    inside `render()` rolls back the entire transaction; the
    //    sequence value returns to the pool (AC-695). The rollback tests
    //    in `invoices-issue.test.ts` (AC-695) and
    //    `invoices-xsd-abort.test.ts` (AC-700) exercise this path.
    const previewInvoice: Invoice = {
      id: invoiceId,
      number,
      status: 'issued',
      projectId: before.projectId,
      cancellationOf: null,
      issuer,
      recipient,
      lines,
      taxMode,
      profile: 'zugferd-en16931',
      totals,
      issueDate,
      performanceDate: before.performanceDate
        ? before.performanceDate.toISOString().slice(0, 10)
        : null,
      cancellationReason: null,
      renderedPdfBinaryDescriptorId: null,
      projectArchived: false,
      // Step 8's UPDATE bumps the draft's version once, then it freezes.
      version: before.version + 1,
      createdAt: before.createdAt.toISOString(),
      updatedAt: now.toISOString(),
      createdBy: before.createdBy,
      updatedBy: userId,
    };
    const rendered: RenderedInvoice = await this.renderer.render({
      invoice: previewInvoice,
      companyProfile: toCompanyProfileResponse(companyProfileRow),
    });

    // 7. Persist the binary descriptor through the ADR-0022 / ADR-0024
    //    pipeline: encrypt with a fresh DEK, wrap against the operator
    //    `age` recipient, `putObject` ciphertext, insert `attachments`
    //    row at `status='ready'`. Returns the descriptor id; we land
    //    it on the invoice row in step 8's single UPDATE.
    const renderedDescriptorId = await this.binary.persistRendered(
      tx,
      rendered,
      before.projectId,
      previewInvoice,
      userId,
    );

    // 8. ONE UPDATE that flips draft→issued and writes the descriptor
    //    in the same statement (so the immutability trigger sees a
    //    single transition from draft, not an UPDATE of an already-
    //    issued row).
    const issuedRow = await applyIssuanceUpdate(tx, invoiceId, {
      number,
      issueDate,
      issuedAt: now,
      issuer,
      recipient,
      lines,
      totals,
      taxMode,
      profile: 'zugferd-en16931',
      renderedPdfBinaryDescriptorId: renderedDescriptorId,
      updatedBy: userId,
    });

    // 9. Move the parent project to `abgerechnet` through the standard
    //    transition path: row lock,
    //    status check, `transition:forward` audit row. Step 2 read the
    //    status without a lock; a project moved out of
    //    `rechnung_faellig` since then rejects the issue rather than
    //    being overwritten (AC-696).
    let transitioned: TransitionResult['project'];
    try {
      const transition = await transitionForwardInTx(
        tx,
        ctx,
        before.projectId,
        userId,
        'rechnung_faellig',
        now,
      );
      collected.push(transition.auditRow);
      transitioned = transition.value.project;
    } catch (err) {
      if (err instanceof ConcurrentModificationError) throw invoiceProjectState();
      if (err instanceof ProjectNotFoundError) throw notFound(STRINGS.entities.project);
      throw err;
    }

    return {
      entityId: invoiceId,
      entityLabel: number,
      value: issuedRow,
      before: {
        status: before.status,
        number: before.number,
        issueDate: before.issueDate,
      },
      after: {
        status: issuedRow.status,
        number: issuedRow.number,
        issueDate: issuedRow.issueDate,
        issuer: issuedRow.issuer,
        recipient: issuedRow.recipient,
        lines: issuedRow.lines,
        totals: issuedRow.totals,
        taxMode: issuedRow.taxMode,
        profile: issuedRow.profile,
        renderedPdfBinaryDescriptorId: issuedRow.renderedPdfBinaryDescriptorId,
      },
      ancestorEntityType: 'project',
      ancestorEntityId: before.projectId,
      ancestorEntityLabel: projectAuditLabel(transitioned),
    };
  }
}
