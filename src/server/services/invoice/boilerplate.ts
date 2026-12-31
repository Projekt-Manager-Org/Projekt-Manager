/**
 * Texts of a rendered invoice that its PDF body and its XML share: the
 * per-tax-mode legal boilerplate (ADR-0026 §Tax modes, AC-693) and the
 * wording for Abschlagsrechnungen (data-model.md §5.15).
 *
 * The §-references are statutory and must appear verbatim on the
 * rendered output; the surrounding German copy is a default the
 * company reviews (ADR-0026 § Compliance boundary), but the §-anchor string
 * (`§ 13b UStG`) is pinned by AC-693's assertions.
 *
 * `standard` mode carries no statutory boilerplate; per-line VAT and the
 * per-rate breakdown in the totals block are the legal anchors for that
 * mode and live in the layout, not in a fixed string.
 */
import { STRINGS } from '../../../config/strings.js';
import { formatCalendarDateDE } from '../../../domain/dateFormat.js';
import type { DeductedAmount, Invoice, TaxMode } from '../../../domain/invoice.js';

/** What an Abschlagsrechnung and its Storno state in place of the performance date. */
export function expectedPerformance(performanceDate: Invoice['performanceDate']): string {
  return performanceDate === null
    ? 'Leistungszeitpunkt noch nicht vereinbart'
    : `${STRINGS.invoices.expectedPerformanceDate}: ${formatCalendarDateDE(performanceDate)}`;
}

/** What a deducted amount is called on the final invoice and its Storno. */
export function deductionLabel({ number, issueDate }: DeductedAmount): string {
  return STRINGS.invoices.totalsDeduction(number, formatCalendarDateDE(issueDate));
}

/**
 * Returns the boilerplate paragraph to render in the document body for
 * the given tax mode, or `null` for `standard` (which has no fixed
 * boilerplate line; the VAT breakdown table carries the statutory
 * shape instead).
 *
 * The strings include the German UI copy AND the §-reference; AC-693
 * asserts on the §-reference substring only, so a future translation
 * change does not break the test. The full sentence is what an actual
 * recipient expects on the invoice.
 */
export function taxModeBoilerplate(mode: TaxMode): string | null {
  switch (mode) {
    case 'standard':
      return null;
    case 'reverse_charge':
      return 'Steuerschuldnerschaft des Leistungsempfängers gemäß § 13b UStG.';
    default: {
      const exhaustive: never = mode;
      throw new Error(`taxModeBoilerplate: unhandled tax mode ${String(exhaustive)}`);
    }
  }
}

/**
 * EN 16931 / UN/CEFACT VAT category code (CategoryCode element on
 * `ApplicableTradeTax`). The values are pinned by EN 16931 and
 * round-trip through the XSD; a mistyped code (`'X'`, `'XX'`) fails
 * the receiver's processor even when the XSD passes.
 *
 * - `S` — Standard rate (the regular 19% / 7% VAT).
 * - `AE` — VAT Reverse Charge (recipient liable, §13b UStG).
 */
export function taxModeCategoryCode(mode: TaxMode): 'S' | 'AE' {
  switch (mode) {
    case 'standard':
      return 'S';
    case 'reverse_charge':
      return 'AE';
    default: {
      const exhaustive: never = mode;
      throw new Error(`taxModeCategoryCode: unhandled tax mode ${String(exhaustive)}`);
    }
  }
}

/**
 * Statutory anchor for the BT-120 ExemptionReason element. For
 * reverse-charge (`AE`) supplies, EN 16931 expects a free-text
 * justification on the header-level ApplicableTradeTax. We mirror the
 * PDF body copy here for receiver-readability.
 *
 * `standard` mode does not require an ExemptionReason — return `null`
 * and the XML builder omits the element.
 */
export function taxModeExemptionReason(mode: TaxMode): string | null {
  return taxModeBoilerplate(mode);
}
