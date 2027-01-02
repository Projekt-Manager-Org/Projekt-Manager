/**
 * In place of the login screen while the server does not say whether the
 * session is valid (AC-975). Asks again until it does, which removes this page.
 */

import { useEffect } from 'react';
import { useAuthStore } from '@/state/authStore';
import { SERVER_UNREACHABLE } from '@/config/serverUnreachable';
import styles from './NotPermittedView.module.css';

export function ServerUnreachablePage() {
  const checkSession = useAuthStore((s) => s.checkSession);

  useEffect(() => {
    let removed = false;
    let timer: ReturnType<typeof setTimeout>;
    const askLater = () => {
      timer = setTimeout(async () => {
        await checkSession();
        if (!removed) askLater();
      }, SERVER_UNREACHABLE.nextTryAfterSeconds * 1000);
    };
    askLater();
    return () => {
      removed = true;
      clearTimeout(timer);
    };
  }, [checkSession]);

  return (
    <div className={styles.container}>
      <div className={styles.panel} role="alert">
        <p className={styles.body}>{SERVER_UNREACHABLE.message}</p>
        <p className={styles.body}>{SERVER_UNREACHABLE.opensByItself}</p>
      </div>
    </div>
  );
}
