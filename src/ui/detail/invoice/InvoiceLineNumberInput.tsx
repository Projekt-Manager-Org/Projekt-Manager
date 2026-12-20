/** A quantity or unit price cell of the draft form, with its error (AC-822). */

import { useId } from 'react';
import { STRINGS } from '@/config/strings';
import styles from './InvoiceSection.module.css';

interface Props {
  value: string;
  invalid: boolean;
  label: string;
  testId: string;
  onChange: (next: string) => void;
}

export function InvoiceLineNumberInput({ value, invalid, label, testId, onChange }: Props) {
  const errorId = useId();
  return (
    <>
      <input
        className={styles.formInput}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        inputMode="decimal"
        aria-label={label}
        aria-invalid={invalid || undefined}
        aria-describedby={invalid ? errorId : undefined}
        data-testid={testId}
      />
      {invalid && (
        <div id={errorId} className={styles.fieldError}>
          {STRINGS.errors.invalidNumber}
        </div>
      )}
    </>
  );
}
