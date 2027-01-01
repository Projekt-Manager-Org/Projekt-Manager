/**
 * The uploads to all projects, on every view: how far the running ones are
 * (AC-916), that they wait for the connection (AC-968) and which failed (AC-832).
 */

import { STRINGS } from '@/config/strings';
import { useAttachmentStore } from '@/state/attachmentStore';
import styles from './UploadBar.module.css';

export function UploadBar() {
  const pendingUploads = useAttachmentStore((s) => s.pendingUploads);
  const arrived = useAttachmentStore((s) => s.arrivedUploads);
  const connectionLost = useAttachmentStore((s) => s.connectionLost);
  const retryUpload = useAttachmentStore((s) => s.retryUpload);
  const dismissUpload = useAttachmentStore((s) => s.dismissUpload);

  const uploads = Object.values(pendingUploads);
  if (uploads.length === 0) return null;
  const running = uploads.filter((upload) => upload.status !== 'failed');
  const failed = uploads.filter((upload) => upload.status === 'failed');

  const total = arrived + running.length;
  // Each file counts the same: the size of a waiting photo is known only once
  // it has been re-encoded, and the percentage would jump then.
  const done = running.reduce((sum, upload) => sum + upload.progress, arrived);
  const percent = Math.floor((100 * done) / total);

  return (
    <div className={styles.bar} data-testid="upload-bar">
      {running.length > 0 && (
        <div className={styles.progress} data-testid="upload-progress">
          <span>{STRINGS.attachments.uploadProgress(arrived, total, percent)}</span>
          <progress
            aria-label={STRINGS.attachments.upload}
            className={styles.track}
            value={percent}
            max={100}
          />
        </div>
      )}
      {connectionLost && (
        <p className={styles.waiting} role="status" data-testid="uploads-wait">
          {STRINGS.attachments.uploadsWaitForConnection}
        </p>
      )}
      {failed.length > 0 && (
        <div className={styles.failures}>
          {failed.map((upload) => (
            <div
              key={upload.clientId}
              className={styles.failure}
              data-testid="upload-failed-row"
              role="alert"
            >
              <span className={styles.message}>
                {upload.fileName} — {upload.errorMessage}
              </span>
              {upload.canRetry && (
                <button
                  type="button"
                  className={styles.retry}
                  onClick={() => void retryUpload(upload.clientId)}
                >
                  {STRINGS.attachments.uploadRetry}
                </button>
              )}
              <button
                type="button"
                className={styles.dismiss}
                onClick={() => dismissUpload(upload.clientId)}
                aria-label={STRINGS.attachments.uploadDismiss}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
