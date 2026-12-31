/**
 * A quantity or unit price cell of the draft form, with its error (AC-822).
 * What is typed on entering it replaces its content (AC-949).
 */

import { useId, useRef } from 'react';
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
  const isEntryByPress = useRef(false);
  const leftWindow = useRef(false);
  return (
    <>
      <input
        className={styles.formInput}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        // A press selects once it is over: selected any earlier, Safari drops the
        // selection again and dragging marks no part.
        onMouseDown={(e) => {
          isEntryByPress.current = document.activeElement !== e.currentTarget;
        }}
        onClick={(e) => {
          const { selectionStart, selectionEnd } = e.currentTarget;
          const hasMarkedPart = selectionStart !== selectionEnd;
          if (isEntryByPress.current && !hasMarkedPart) e.currentTarget.select();
          isEntryByPress.current = false;
        }}
        // Any other way in, such as the next key of a phone's keyboard.
        onFocus={(e) => {
          if (!isEntryByPress.current && !leftWindow.current) e.currentTarget.select();
          leftWindow.current = false;
        }}
        // Leaving the window blurs the field but keeps it the active element.
        // Coming back in the middle of typing must not select what was typed.
        onBlur={(e) => {
          leftWindow.current = document.activeElement === e.currentTarget;
          isEntryByPress.current = false;
        }}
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
