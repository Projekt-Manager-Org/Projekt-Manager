/**
 * A value of a project that opens its dialog when clicked. Bordered, so that it
 * reads as a control without hover, on a phone.
 */

import type { ReactNode } from 'react';
import styles from './DetailFieldButton.module.css';

interface Props {
  onClick: () => void;
  testId: string;
  children: ReactNode;
}

export function DetailFieldButton({ onClick, testId, children }: Props) {
  return (
    <button type="button" className={styles.button} onClick={onClick} data-testid={testId}>
      {children}
    </button>
  );
}
