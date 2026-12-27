/**
 * In place of the app after a render crash. The router logs the error to the
 * console; this replaces its English page with the stack trace.
 */

import { STRINGS } from '@/config/strings';
import styles from './NotPermittedView.module.css';

export function CrashPage() {
  return (
    <div className={styles.container}>
      <div className={styles.panel} role="alert">
        <p className={styles.body}>{STRINGS.ui.crashed}</p>
        <div className={styles.actions}>
          <button
            type="button"
            className={styles.homeLink}
            onClick={() => window.location.reload()}
          >
            {STRINGS.ui.reload}
          </button>
        </div>
      </div>
    </div>
  );
}
