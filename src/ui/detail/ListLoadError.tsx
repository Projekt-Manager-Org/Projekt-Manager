/** A failed list load, shown in place of the list with a retry (AC-808, AC-904). */

import { STRINGS } from '@/config/strings';
import styles from './ProjectDetail.module.css';

export function ListLoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className={styles.errorBanner} role="alert">
      <span>{message}</span>
      <button type="button" className={styles.retryButton} onClick={onRetry}>
        {STRINGS.attachments.uploadRetry}
      </button>
    </div>
  );
}
