/** A note below a field, which names it in `aria-describedby`. */

import type { ReactNode } from 'react';
import styles from './FieldHint.module.css';

export function FieldHint({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <div id={id} className={styles.hint}>
      {children}
    </div>
  );
}
