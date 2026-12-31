/**
 * Invoice cancellation atom — split off `InvoiceService` per C-SIZE.
 *
 * Cancel mirrors the issuance atom against a `storno` sub-sequence,
 * in ONE transaction (steps 1–5 below): allocate the `(year, 'storno')`
 * number, build the Storno (snapshots copied from the original, amounts
 * negated), render and persist its PDF, insert it, flip the original
 * to `cancelled`, write TWO audit rows (`invoice:cancel` on the
 * original, `invoice:issue` on the Storno — the Storno is itself an
 * issuance), commit; then ONE SSE event. Any failure rolls back the number (AC-695). The project
 * status is never touched (AC-704).
 */

import crypto from 'node:crypto';
import type { Database, MutatingDatabase } from '../db/connection.js';
import type { ServiceLogger } from './Logger.js';
import { mutateInTx, dispatchAuditRows } from './mutate.js';
import { projectAuditLabel } from '../../domain/audit.js';
import { getProjectRowById } from '../repositories/project.js';
import type { AuditLogRow } from './audit-publisher.js';
import {
  negateInvoiceLines,
  negateInvoiceDeductions,
  negateInvoiceTotals,
  type Invoice,
  type InvoiceDeduction,
  type InvoiceLine,
  type InvoiceTotals,
  type InvoiceIssuerSnapshot,
  type InvoiceRecipientSnapshot,
  type TaxMode,
  type InvoiceProfile,
  type InvoiceType,
} from '../../domain/invoice.js';
import {
  toInvoiceResponse,
  getInvoiceRowForMutation,
  allocateInvoiceNumber,
  insertStornoInvoice,
  applyCancellationFlip,
  type InvoiceRow,
} from '../repositories/invoice-read.js';
import { readSingleton, toCompanyProfileResponse } from './CompanyProfileService.js';
import { InvoiceRenderer } from './InvoiceRenderer.js';
import { notFound, conflict, invoiceNotIssued, invoiceAlreadyCancelled } from '../errors.js';
import { STRINGS } from '../../config/strings.js';
import { calendarDateDE } from '../../domain/dateFormat.js';
import { emitInvoiceChanged, emitStorageUsageChanged } from '../sse/emitters.js';
import { InvoiceBinaryService } from './InvoiceBinaryService.js';
import { assertNotDeducted } from './invoiceDeductions.js';

/**
 * Shape returned by the cancel call (pinned exactly
 * as `{ original, storno }` per the wire contract assertion in the
 * `invoices-cancel.test.ts` happy path).
 */
export interface CancelResult {
  original: Invoice;
  storno: Invoice;
}

export interface CancelInput {
  reason?: string | null;
}

/** What the cancel atom wrote, for its two audit rows and the response. */
interface CancellationWrites {
  originalRow: InvoiceRow;
  stornoRow: InvoiceRow;
  stornoId: string;
  stornoNumber: string;
  ancestorLabel: string;
}

export class InvoiceCancelService {
  private readonly renderer: InvoiceRenderer;
  constructor(
    private db: Database,
    private binary: InvoiceBinaryService,
    renderer?: InvoiceRenderer,
  ) {
    // Injectable like `InvoiceIssueService`'s, for the race test in
    // `invoices-abschlag.test.ts`.
    this.renderer = renderer ?? new InvoiceRenderer();
  }

  /**
   * Cancel an issued invoice — create the Stornorechnung sibling, flip
   * the original to `'cancelled'`, write TWO audit rows in one tx,
   * emit ONE SSE event post-commit (AC-833).
   *
   * Invariant: the cancel atom commits EXACTLY two audit rows AND
   * dispatches EXACTLY one SSE event. Because this path uses a bespoke
   * `db.transaction(...)` with two `mutateInTx(...)` calls (instead of
   * the single-action `mutate()` wrapper), the post-commit
   * `dispatchAuditRows(collected)` below is the manual replacement for
   * what `mutate()` would otherwise publish for us — it pumps both
   * collected audit rows through the same publisher in one shot. A
   * future maintainer adding state or steps to this path MUST preserve
   * that one-dispatch invariant: collect every audit row into
   * `collected`, do not introduce a second `dispatchAuditRows` call,
   * and do not let `mutate()` (with its built-in dispatch) sneak back
   * into the cancel atom — that would double-publish.
   *
   * Rejections (AC-705):
   *   - draft → 409 `INVOICE_NOT_ISSUED`
   *   - cancelled → 409 `INVOICE_ALREADY_CANCELLED`
   *   - Storno → 409 `CONFLICT`
   *   - an Abschlagsrechnung an issued final invoice deducts → 409
   *     `CONFLICT` (AC-946)
   */
  async cancel(
    id: string,
    input: CancelInput,
    userId: string,
    log: ServiceLogger,
    correlationId?: string | null,
    // Clock seam — defaults to the wall clock in production. The seed
    // and tests inject a fixed Date to control the Storno's
    // `issueDate` AND the gapless number-year allocation (must agree,
    // otherwise a backdated Storno would desync from `ST-YYYY-NNNN`).
    now: Date = new Date(),
  ): Promise<CancelResult> {
    const ctx = {
      actorKind: 'user' as const,
      actorId: userId,
      correlationId: correlationId ?? null,
    };

    const collected: AuditLogRow[] = [];
    const result = await this.db.transaction(async (tx) => {
      const before = await getInvoiceRowForMutation(tx, id);
      if (!before) throw notFound(STRINGS.entities.invoice);
      if (before.status === 'draft') throw invoiceNotIssued();
      if (before.status === 'cancelled') throw invoiceAlreadyCancelled();
      if (before.cancellationOf !== null) throw conflict(STRINGS.errors.stornoNotCancellable);
      await assertNotDeducted(tx, before);

      // 5. Two audit rows in one tx (AC-623). Project status is
      //    deliberately NOT flipped — AC-704.
      const cancelAudit = await mutateInTx(tx, ctx, {
        entityType: 'invoice',
        action: 'invoice:cancel',
        // Steps 1–4 run here: the writes need this run's handle (ADR-0021).
        run: async (mtx) => {
          const written = await this.writeCancellation(mtx, before, input, userId, now);
          return {
            entityId: id,
            entityLabel: written.originalRow.number,
            value: written,
            before: { status: before.status },
            after: { status: written.originalRow.status },
            ancestorEntityType: 'project',
            ancestorEntityId: before.projectId,
            ancestorEntityLabel: written.ancestorLabel,
          };
        },
      });
      collected.push(cancelAudit.auditRow);
      const { originalRow, stornoRow, stornoId, stornoNumber, ancestorLabel } = cancelAudit.value;

      const stornoAudit = await mutateInTx(tx, ctx, {
        entityType: 'invoice',
        action: 'invoice:issue',
        run: async () => ({
          entityId: stornoId,
          entityLabel: stornoNumber,
          value: stornoRow,
          before: {},
          after: {
            status: stornoRow.status,
            number: stornoRow.number,
            cancellationOf: stornoRow.cancellationOf,
            issuer: stornoRow.issuer,
            recipient: stornoRow.recipient,
            type: stornoRow.type,
            lines: stornoRow.lines,
            deductions: stornoRow.deductions,
            totals: stornoRow.totals,
            taxMode: stornoRow.taxMode,
            profile: stornoRow.profile,
            cancellationReason: stornoRow.cancellationReason,
            renderedPdfBinaryDescriptorId: stornoRow.renderedPdfBinaryDescriptorId,
          },
          ancestorEntityType: 'project',
          ancestorEntityId: before.projectId,
          ancestorEntityLabel: ancestorLabel,
        }),
      });
      collected.push(stornoAudit.auditRow);

      return {
        original: toInvoiceResponse(originalRow, false),
        storno: toInvoiceResponse(stornoRow, false),
      };
    });

    // Post-commit dispatch — both audit rows ride the publisher.
    await dispatchAuditRows(collected);
    // Exactly ONE `invoice_changed` for the cancel atom (AC-833). Both
    // rows changed; one invalidation is enough — the client refetches the
    // gated list anyway.
    emitInvoiceChanged();
    // AC-833: the Storno's PDF counts in the visible total.
    emitStorageUsageChanged();

    log.info({ invoiceId: id, stornoId: result.storno.id }, 'invoice_cancelled');
    return result;
  }

  /**
   * Steps 1–4 of the cancel atom plus the ancestor-label read. Takes the
   * audit-gated handle: it runs inside the `invoice:cancel` mutation.
   */
  private async writeCancellation(
    tx: MutatingDatabase,
    before: InvoiceRow,
    input: CancelInput,
    userId: string,
    now: Date,
  ): Promise<CancellationWrites> {
    // 1. Allocate from `(year, 'storno')`. The Storno is issued on the
    //    calendar date in Germany at `now` (the clock seam); the year
    //    comes from it, so `ST-YYYY-NNNN` agrees with `issueDate`
    //    (AC-690).
    const issueDate = calendarDateDE(now);
    const year = Number(issueDate.slice(0, 4));
    const { number: stornoNumber } = await allocateInvoiceNumber(tx, year, 'storno');

    // 2. Build the Storno's snapshot fields. Same rule as the issue
    //    path: the persistence-layer immutability trigger blocks
    //    UPDATEs on `status='issued'` rows except the cancellation
    //    flip, so we cannot INSERT-then-UPDATE-descriptor. Render
    //    first, then INSERT the Storno with the descriptor in one
    //    shot. Snapshots copied byte-for-byte from the original
    //    (AC-703): issuer / recipient / taxMode / profile /
    //    performanceDate.
    const stornoId = crypto.randomUUID();
    const stornoLines = negateInvoiceLines(before.lines as InvoiceLine[]);
    const stornoDeductions = negateInvoiceDeductions(before.deductions as InvoiceDeduction[]);
    const stornoTotals = negateInvoiceTotals(before.totals as InvoiceTotals);
    const cancellationReason = input.reason && input.reason.trim().length > 0 ? input.reason : null;

    // 3. Render the Storno PDF from the synthesised snapshot. A
    //    throw rolls back the whole cancel atom, including the
    //    sequence allocation. The company profile read shares the
    //    cancel transaction's snapshot — a concurrent PUT to the
    //    profile cannot drift the Storno's rendered visual style
    //    away from the persisted `issuer` block.
    const profileRow = await readSingleton(tx);
    const profile = toCompanyProfileResponse(profileRow);
    const stornoPreview: Invoice = {
      id: stornoId,
      number: stornoNumber,
      status: 'issued',
      type: before.type as InvoiceType,
      projectId: before.projectId,
      cancellationOf: before.id,
      issuer: before.issuer as InvoiceIssuerSnapshot,
      recipient: before.recipient as InvoiceRecipientSnapshot,
      lines: stornoLines,
      deductions: stornoDeductions,
      taxMode: before.taxMode as TaxMode,
      profile: before.profile as InvoiceProfile,
      totals: stornoTotals,
      issueDate,
      performanceDate: before.performanceDate
        ? before.performanceDate.toISOString().slice(0, 10)
        : null,
      cancellationReason,
      renderedPdfBinaryDescriptorId: null,
      projectArchived: false,
      version: 1,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      createdBy: userId,
      updatedBy: userId,
    };
    const rendered = await this.renderer.render({
      invoice: stornoPreview,
      companyProfile: profile,
      // The customer knows the original by number and date (#548).
      precedingInvoice: {
        number: before.number!,
        issueDate: before.issueDate!.toISOString().slice(0, 10),
      },
    });
    const stornoDescriptor = await this.binary.persistRendered(
      tx,
      rendered,
      before.projectId,
      stornoPreview,
      userId,
    );

    const stornoRow = await insertStornoInvoice(tx, {
      id: stornoId,
      projectId: before.projectId,
      type: before.type,
      number: stornoNumber,
      issueDate,
      performanceDate: before.performanceDate,
      taxMode: before.taxMode as TaxMode,
      profile: before.profile as InvoiceProfile,
      issuer: before.issuer as InvoiceIssuerSnapshot,
      recipient: before.recipient as InvoiceRecipientSnapshot,
      lines: stornoLines,
      deductions: stornoDeductions,
      totals: stornoTotals,
      cancellationOf: before.id,
      cancellationReason,
      renderedPdfBinaryDescriptorId: stornoDescriptor,
      createdBy: userId,
      updatedBy: userId,
    });

    // 4. Flip the original to `cancelled`.
    const originalRow = await applyCancellationFlip(tx, before.id, userId, now);

    // Snapshot the parent project's audit label once, inside the
    // same tx. Both audit rows share the same ancestor; one read
    // keeps the label consistent and avoids two round-trips.
    // FK from invoice→project guarantees existence — a missing row
    // here is a programmer/integrity error.
    const projectRow = await getProjectRowById(tx, before.projectId);
    if (!projectRow) {
      throw new Error(`cancel: project ${before.projectId} missing for invoice ${before.id}`);
    }
    const ancestorLabel = projectAuditLabel(projectRow);

    return { originalRow, stornoRow, stornoId, stornoNumber, ancestorLabel };
  }
}
