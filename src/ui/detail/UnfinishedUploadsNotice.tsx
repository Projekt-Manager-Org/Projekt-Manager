/** Names the files the user picked that never arrived (AC-875, AC-876). */

import { useEffect } from 'react';
import { STRINGS } from '@/config/strings';
import { formatDateTimeDE } from '@/domain/dateFormat';
import { useAttachmentStore } from '@/state/attachmentStore';
import { useUnfinishedUploadStore } from '@/state/unfinishedUploadStore';
import styles from './UnfinishedUploadsNotice.module.css';

export function UnfinishedUploadsNotice({ projectId }: { projectId: string }) {
  const files = useUnfinishedUploadStore((s) => s.byProject[projectId]);
  const load = useUnfinishedUploadStore((s) => s.load);
  const dismiss = useUnfinishedUploadStore((s) => s.dismiss);
  // Until the attachment list is there, a file may still turn out to have arrived.
  const listLoaded = useAttachmentStore((s) => s.byProject[projectId] !== undefined);

  useEffect(() => {
    void load(projectId);
  }, [load, projectId]);

  if (!listLoaded || !files?.length) return null;

  return (
    <div className={styles.notice} role="status" data-testid="unfinished-uploads">
      <div className={styles.header}>
        <span>{STRINGS.attachments.unfinishedUploads}</span>
        <button type="button" className={styles.hideButton} onClick={() => dismiss(projectId)}>
          {STRINGS.attachments.unfinishedUploadsHide}
        </button>
      </div>
      <ul className={styles.files}>
        {files.map((file) => (
          <li key={file.key}>
            {file.fileName} — {formatDateTimeDE(file.pickedAt)}
          </li>
        ))}
      </ul>
    </div>
  );
}
