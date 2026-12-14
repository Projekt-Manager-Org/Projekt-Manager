/**
 * A failed attachment-list load, shown in place of the list with a retry
 * (AC-808) — the gallery and the binary list render it alike. Same shape
 * as the Papierkorb's error state.
 */

import { STRINGS } from '@/config/strings';
import { useAttachmentStore } from '@/state/attachmentStore';
import styles from './ProjectDetail.module.css';

/** Null while the project's list loaded; the error banner otherwise. */
export function AttachmentListLoadError({ projectId }: { projectId: string }) {
  const message = useAttachmentStore((s) => s.loadErrorByProject[projectId]);
  const fetchForProject = useAttachmentStore((s) => s.fetchForProject);
  if (message === undefined) return null;
  return (
    <div className={styles.errorBanner} role="alert">
      <span>{message}</span>
      <button
        type="button"
        className={styles.retryButton}
        onClick={() => void fetchForProject(projectId)}
      >
        {STRINGS.attachments.uploadRetry}
      </button>
    </div>
  );
}
