/**
 * What a final invoice deducts for its project's Abschlagsrechnungen
 * (data-model.md §5.15 `deductions`, ADR-0026 § Abschlagsrechnungen):
 * derived on a draft save, checked when the draft is issued, and the reason
 * a deducted Abschlagsrechnung cannot be cancelled.
 */

import type { TransactionalDatabase, TxHandle } from '../db/connection.js';
import { STRINGS } from '../../config/strings.js';
import {
  defaultReceived,
  deriveInvoiceDeduction,
  isDeductible,
  isValidReceived,
  type InvoiceDeduction,
  type InvoiceDeductionInput,
  type InvoiceType,
  type NumberedInvoice,
  type TaxMode,
} from '../../domain/invoice.js';
import { conflict, validationError } from '../errors.js';
import {
  getProjectInvoicesOfType,
  lockIssuedAbschlaege,
  toInvoiceResponse,
  type InvoiceRow,
} from '../repositories/invoice-read.js';

async function deductibleInvoices(
  db: TransactionalDatabase,
  projectId: string,
): Promise<NumberedInvoice[]> {
  const rows = await getProjectInvoicesOfType(db, projectId, 'abschlag');
  return rows.map((row) => toInvoiceResponse(row, false)).filter(isDeductible);
}

/**
 * The deductions of a draft (AC-934): per Abschlagsrechnung of the project
 * what the client `sent`, else what the draft already `kept`, else the
 * default. `cancelled` stays what the client was shown, or the issue could
 * not tell that the user has not seen a cancellation (AC-942).
 */
export async function resolveDeductions(
  db: TransactionalDatabase,
  projectId: string,
  type: InvoiceType,
  sent: InvoiceDeductionInput[],
  kept: InvoiceDeductionInput[] = [],
): Promise<InvoiceDeduction[]> {
  const abschlaege = type === 'final' ? await deductibleInvoices(db, projectId) : [];
  const known = new Map(abschlaege.map((abschlag) => [abschlag.id, abschlag]));
  for (const { invoiceId, received } of sent) {
    const abschlag = known.get(invoiceId);
    if (!abschlag || !isValidReceived(received, abschlag)) {
      throw validationError(STRINGS.errors.invalidInput, { invalidFields: ['deductions'] });
    }
  }
  const entered = new Map([...kept, ...sent].map((deduction) => [deduction.invoiceId, deduction]));
  return abschlaege.map((abschlag) =>
    deriveInvoiceDeduction(
      abschlag,
      entered.get(abschlag.id) ?? {
        cancelled: abschlag.status === 'cancelled',
        received: defaultReceived(abschlag),
      },
    ),
  );
}

/**
 * Refuses to issue a final invoice whose deductions are not those of its
 * project (AC-942) or cannot be deducted in its tax mode (AC-943). The
 * locks hold until commit, so no cancellation commits in between; an
 * Abschlagsrechnung issued meanwhile is refused on its side, as its project
 * has left the states it can be issued in (AC-941).
 */
export async function assertDeductionsCurrent(
  tx: TxHandle,
  projectId: string,
  taxMode: TaxMode,
  deductions: InvoiceDeduction[],
): Promise<void> {
  await lockIssuedAbschlaege(tx, projectId);
  for (const abschlag of await deductibleInvoices(tx, projectId)) {
    const deduction = deductions.find((d) => d.invoiceId === abschlag.id);
    if (!deduction) throw conflict(STRINGS.errors.abschlagMissing(abschlag.number));
    if (deduction.cancelled !== (abschlag.status === 'cancelled')) {
      throw conflict(STRINGS.errors.abschlagCancelledMeanwhile(abschlag.number));
    }
    if (deduction.received !== 0 && abschlag.taxMode !== taxMode) {
      throw validationError(STRINGS.errors.abschlagTaxMode(abschlag.number));
    }
  }
}

/** Refuses to cancel an Abschlagsrechnung an issued final invoice deducts (AC-946). */
export async function assertNotDeducted(tx: TxHandle, invoice: InvoiceRow): Promise<void> {
  if (invoice.type !== 'abschlag') return;
  const finals = await getProjectInvoicesOfType(tx, invoice.projectId, 'final');
  const deductedBy = finals.find(
    (final) =>
      final.status === 'issued' &&
      final.cancellationOf === null &&
      (final.deductions as InvoiceDeduction[]).some(
        (d) => d.invoiceId === invoice.id && d.received !== 0,
      ),
  );
  if (deductedBy) throw conflict(STRINGS.errors.abschlagDeducted(deductedBy.number!));
}
