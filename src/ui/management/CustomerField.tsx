/** A labelled text field of the customer forms. */

import { useId } from 'react';
import type { StoredHint as Hint } from '@/hooks/useFormValues';
import { StoredHint } from '../common/StoredHint';
import styles from './Management.module.css';

interface Props {
  label: string;
  value: string;
  onChange: (value: string) => void;
  /** What another user stored instead of the entry (AC-379). */
  storedHint: Hint | undefined;
  multiline?: boolean;
  disabled?: boolean;
  autoFocus?: boolean;
  testId?: string;
}

export function CustomerField({
  label,
  value,
  onChange,
  storedHint,
  multiline = false,
  disabled,
  autoFocus,
  testId,
}: Props) {
  const id = useId();
  const field = {
    id,
    value,
    disabled,
    autoFocus,
    'aria-describedby': storedHint?.id,
    'data-testid': testId,
  };
  return (
    <div className={styles.formGroup}>
      <label className={styles.formLabel} htmlFor={id}>
        {label}
      </label>
      {multiline ? (
        <textarea
          {...field}
          className={styles.formTextarea}
          onChange={(e) => onChange(e.target.value)}
        />
      ) : (
        <input {...field} className={styles.formInput} onChange={(e) => onChange(e.target.value)} />
      )}
      <StoredHint hint={storedHint} />
    </div>
  );
}
