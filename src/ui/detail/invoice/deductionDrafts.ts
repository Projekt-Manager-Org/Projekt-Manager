/** The received amounts of a final draft, as its form holds them (ui/invoices.md §8.16.2). */

import {
  defaultReceived,
  deriveInvoiceDeduction,
  isDeductible,
  isValidReceived,
  type Invoice,
  type InvoiceDeduction,
  type InvoiceDeductionInput,
  type NumberedInvoice,
} from '@/domain/invoice';
import { decimalInputValue, parseDecimalInput } from '@/ui/utils/decimalInput';

export interface DeductionDraft {
  abschlag: Pick<NumberedInvoice, 'id' | 'number' | 'issueDate' | 'taxMode' | 'totals'>;
  /** As the form shows it, whatever happens to the Abschlagsrechnung meanwhile (AC-942). */
  cancelled: boolean;
  received: string;
}

/** Each deduction is a form field of its own: another user may change one of them (AC-379). */
export type DeductionFields = Record<`deduction-${string}`, DeductionDraft>;

const keyOf = (invoiceId: string) => `deduction-${invoiceId}` as const;

export const deductionField = ({ abschlag }: DeductionDraft) => keyOf(abschlag.id);

/**
 * One per Abschlagsrechnung among the project's `invoices`, oldest first. One
 * cancelled since the draft was `saved` starts at its default again.
 */
export function deductionFields(invoices: Invoice[], saved: InvoiceDeduction[]): DeductionFields {
  const drafts = invoices
    .filter(isDeductible)
    .sort((a, b) => a.issueDate.localeCompare(b.issueDate) || a.number.localeCompare(b.number))
    .map((invoice) => {
      const { id, number, issueDate, taxMode, totals } = invoice;
      const cancelled = invoice.status === 'cancelled';
      const kept = saved.find((d) => d.invoiceId === id && d.cancelled === cancelled);
      return {
        abschlag: { id, number, issueDate, taxMode, totals },
        cancelled,
        received: decimalInputValue(kept?.received ?? defaultReceived(invoice)),
      };
    });
  return Object.fromEntries(drafts.map((draft) => [deductionField(draft), draft]));
}

/** The deductions among the values of a form, in the order of `deductionFields`. */
export function deductionsIn(values: DeductionFields): DeductionDraft[] {
  return Object.keys(values).flatMap((key) =>
    key.startsWith('deduction-') ? [values[key as keyof DeductionFields]!] : [],
  );
}

/** `null` while the entry is no amount §5.15 allows (AC-936). */
export function parseReceived({ abschlag, received }: DeductionDraft): number | null {
  const amount = parseDecimalInput(received);
  return amount !== null && isValidReceived(amount, abschlag) ? amount : null;
}

/** `null` while an entry is invalid. */
export function toWireDeductions(drafts: DeductionDraft[]): InvoiceDeductionInput[] | null {
  const wire: InvoiceDeductionInput[] = [];
  for (const draft of drafts) {
    const received = parseReceived(draft);
    if (received === null) return null;
    wire.push({ invoiceId: draft.abschlag.id, cancelled: draft.cancelled, received });
  }
  return wire;
}

/** What the server derives from the entries; `null` while one is invalid. */
export function derivedDeductions(drafts: DeductionDraft[]): InvoiceDeduction[] | null {
  return (
    toWireDeductions(drafts)?.map((wire, i) => deriveInvoiceDeduction(drafts[i]!.abschlag, wire)) ??
    null
  );
}
