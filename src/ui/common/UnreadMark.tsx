/** `Neu`: something happened on the project since the user last viewed it (AC-960). */

import { STRINGS } from '@/config/strings';
import styles from './UnreadMark.module.css';

export function UnreadMark() {
  return (
    <span className={styles.mark} title={STRINGS.projects.unreadHint}>
      {STRINGS.projects.unread}
    </span>
  );
}
