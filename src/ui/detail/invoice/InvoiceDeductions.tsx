/** `Erhaltene Abschläge` in the form of a final draft (ui/invoices.md §8.16.2). */

import { useId } from 'react';
import { STRINGS } from '@/config/strings';
import { formatCalendarDateDE, formatCurrencyDE } from '@/domain/dateFormat';
import { StoredHint } from '@/ui/common/StoredHint';
import { parseReceived, type DeductionDraft } from './deductionDrafts';
import styles from './InvoiceSection.module.css';

interface Props {
  deductions: DeductionDraft[];
  /** What another user stored instead of the entries (AC-379). */
  storedInstead: DeductionDraft[] | undefined;
  onChange: (next: DeductionDraft[]) => void;
}

export function InvoiceDeductions({ deductions, storedInstead, onChange }: Props) {
  if (deductions.length === 0) return null;
  return (
    <section className={styles.formSection}>
      <h3 className={styles.formSectionHeading}>{STRINGS.invoices.deductionsHeading}</h3>
      {deductions.map((deduction) => (
        <DeductionRow
          key={deduction.abschlag.id}
          deduction={deduction}
          stored={storedInstead?.find((d) => d.abschlag.id === deduction.abschlag.id)?.received}
          onChange={(received) =>
            onChange(deductions.map((d) => (d === deduction ? { ...d, received } : d)))
          }
        />
      ))}
    </section>
  );
}

interface RowProps {
  deduction: DeductionDraft;
  stored: string | undefined;
  onChange: (received: string) => void;
}

function DeductionRow({ deduction, stored, onChange }: RowProps) {
  const id = useId();
  const { abschlag, cancelled, received } = deduction;
  const invalid = parseReceived(deduction) === null;
  const errorId = `${id}-error`;
  const hint =
    stored !== undefined && stored !== received ? { id: `${id}-stored`, text: stored } : undefined;
  const describedBy = [invalid && errorId, hint?.id].filter(Boolean).join(' ');
  return (
    <div
      className={styles.formGrid}
      role="group"
      aria-label={abschlag.number}
      data-testid={`invoice-deduction-${abschlag.id}`}
    >
      <div>
        <div>
          {abschlag.number}{' '}
          {cancelled && (
            <span className={`${styles.statusBadge} ${styles.statusCancelled}`}>
              {STRINGS.invoices.statusCancelled}
            </span>
          )}
        </div>
        <div className={styles.formHint}>
          {formatCalendarDateDE(abschlag.issueDate)} ·{' '}
          {formatCurrencyDE(abschlag.totals.grossGrandTotal)}
        </div>
      </div>
      <div className={styles.formField}>
        <label className={styles.formLabel} htmlFor={id}>
          {STRINGS.invoices.formReceived}
        </label>
        <input
          id={id}
          className={styles.formInput}
          value={received}
          onChange={(e) => onChange(e.target.value)}
          inputMode="decimal"
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy || undefined}
        />
        {invalid && (
          <div id={errorId} className={styles.fieldError}>
            {STRINGS.invoices.formReceivedInvalid(
              formatCurrencyDE(abschlag.totals.grossGrandTotal),
            )}
          </div>
        )}
        <StoredHint hint={hint} />
      </div>
    </div>
  );
}
