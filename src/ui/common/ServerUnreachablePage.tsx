/**
 * In place of the login screen while the server does not say whether the
 * session is valid (AC-884).
 */

import { useAuthStore } from '@/state/authStore';
import { STRINGS } from '@/config/strings';
import styles from './NotPermittedView.module.css';

export function ServerUnreachablePage() {
  const checkSession = useAuthStore((s) => s.checkSession);

  return (
    <div className={styles.container}>
      <div className={styles.panel} role="alert">
        <p className={styles.body}>{STRINGS.ui.serverUnreachable}</p>
        <div className={styles.actions}>
          <button type="button" className={styles.homeLink} onClick={() => void checkSession()}>
            {STRINGS.ui.checkAgain}
          </button>
        </div>
      </div>
    </div>
  );
}
