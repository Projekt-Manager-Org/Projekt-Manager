/**
 * Disables every control inside it while `locked` — the native
 * `<fieldset disabled>` reaches inputs, selects, textareas and buttons at
 * any depth. Wraps a form dialog's content for its in-flight lock
 * (AC-757, `useInFlight`). Renders no box of its own.
 *
 * Non-native widgets (div-based dropdown options) are not reached: hide or
 * guard them while locked.
 */

import type { ReactNode } from 'react';
import styles from './LockFieldset.module.css';

export function LockFieldset({ locked, children }: { locked: boolean; children: ReactNode }) {
  return (
    <fieldset className={styles.lock} disabled={locked}>
      {children}
    </fieldset>
  );
}
