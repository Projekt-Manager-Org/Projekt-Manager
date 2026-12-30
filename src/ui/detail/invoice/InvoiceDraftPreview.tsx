/**
 * What an `Ausstellen` / `Verwerfen` confirmation acts on (ui/project-detail.md
 * §8.15.11, AC-728, AC-937): the draft as the dialog opened — type,
 * recipient, lines, `taxMode`, `performanceDate`, deductions, totals. Rendered from the snapshot the
 * dialog sends the version of, never from the live row: a background
 * refresh behind the dialog must not change what the user confirms.
 */

import { STRINGS } from '@/config/strings';
import { labelForTaxMode, type Invoice } from '@/domain/invoice';
import { formatCurrencyDE, formatCalendarDateDE } from '@/domain/dateFormat';
import { decimalInputValue } from '@/ui/utils/decimalInput';
import { InvoiceDeductionRows } from './InvoiceDeductionRows';
import styles from './InvoiceDraftPreview.module.css';

export function InvoiceDraftPreview({ invoice }: { invoice: Invoice }) {
  const { recipient, totals } = invoice;
  return (
    <div className={styles.preview} data-testid="invoice-draft-preview">
      <dl className={styles.meta}>
        <dt>{STRINGS.invoices.detailLabelType}</dt>
        <dd>{STRINGS.invoices.typeNames[invoice.type]}</dd>
        <dt>{STRINGS.invoices.detailHeadingRecipient}</dt>
        <dd>
          {recipient.name || '—'}
          {recipient.address && (
            <>
              <br />
              {recipient.address.street}, {recipient.address.zip} {recipient.address.city}
            </>
          )}
          {recipient.ustId && (
            <>
              <br />
              {STRINGS.invoices.formRecipientUstId}: {recipient.ustId}
            </>
          )}
        </dd>
        <dt>
          {invoice.type === 'abschlag'
            ? STRINGS.invoices.expectedPerformanceDate
            : STRINGS.invoices.detailLabelPerformanceDate}
        </dt>
        <dd>{invoice.performanceDate ? formatCalendarDateDE(invoice.performanceDate) : '—'}</dd>
        <dt>{STRINGS.invoices.detailLabelTaxMode}</dt>
        <dd>
          {labelForTaxMode(invoice.taxMode, {
            standard: STRINGS.companyProfile.taxModeStandard,
            reverseCharge: STRINGS.companyProfile.taxModeReverseCharge,
          })}
        </dd>
      </dl>
      <ul className={styles.lines} aria-label={STRINGS.invoices.detailHeadingLines}>
        {invoice.lines.map((line, i) => (
          <li key={i}>
            <span>
              {decimalInputValue(line.quantity)} {line.unit} {line.description}
            </span>
            <span>{formatCurrencyDE(line.lineTotal)}</span>
          </li>
        ))}
      </ul>
      <dl className={styles.totals}>
        <InvoiceDeductionRows
          lines={invoice.lines}
          deductions={invoice.deductions}
          rowClassName={styles.totalsRow}
        />
        <div className={styles.totalsRow}>
          <dt>{STRINGS.invoices.totalsNet}</dt>
          <dd>{formatCurrencyDE(totals.netGrandTotal)}</dd>
        </div>
        {totals.perRate.map((r) => (
          <div key={r.taxRate} className={styles.totalsRow}>
            <dt>{STRINGS.invoices.totalsTaxAt(r.taxRate)}</dt>
            <dd>{formatCurrencyDE(r.taxAmount)}</dd>
          </div>
        ))}
        <div className={styles.totalsRow}>
          <dt>{STRINGS.invoices.totalsGross}</dt>
          <dd>{formatCurrencyDE(totals.grossGrandTotal)}</dd>
        </div>
      </dl>
    </div>
  );
}
