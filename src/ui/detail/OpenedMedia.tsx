/**
 * A photo or video opened in the gallery's lightbox, with its download
 * (AC-416). The content is loaded once, as a whole, and shown from a `blob:`
 * URL:
 *   - The browser's own `Save image as` skips the Service Worker, which alone
 *     answers the synthetic-origin URL (#1639).
 *   - A player needs parts of a video to jump in it; the Service Worker
 *     decrypts whole files (ADR-0024).
 */

import { useEffect, useState } from 'react';
import { STRINGS } from '@/config/strings';
import type { Attachment } from '@/domain/types';
import { loadErrorOf, type AttachmentLoadError } from '@/sw/syntheticOrigin';
import { triggerBlobDownload } from '@/ui/utils/downloadFile';
import styles from './ProjectDetail.module.css';

interface OpenedMediaProps {
  src: string;
  attachment: Attachment;
  onLoadError: (error: AttachmentLoadError) => void;
}

export function OpenedMedia({ src, attachment, onLoadError }: OpenedMediaProps) {
  const [content, setContent] = useState<{ blob: Blob; url: string } | null>(null);
  const [videoNotShown, setVideoNotShown] = useState(false);

  useEffect(() => {
    const aborter = new AbortController();
    let url: string | undefined;
    const load = async (): Promise<void> => {
      try {
        const response = await fetch(src, { signal: aborter.signal });
        if (!response.ok) {
          onLoadError(loadErrorOf(response));
          return;
        }
        const blob = await response.blob();
        if (aborter.signal.aborted) return;
        url = URL.createObjectURL(blob);
        setContent({ blob, url });
      } catch {
        if (!aborter.signal.aborted) onLoadError('load-failed');
      }
    };
    void load();
    return () => {
      aborter.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [src, onLoadError]);

  if (!content) {
    return (
      <p role="status" className={styles.lightboxMessage}>
        {STRINGS.ui.loading}
      </p>
    );
  }
  return (
    <>
      <button
        type="button"
        className={`${styles.downloadButton} ${styles.lightboxDownload}`}
        onClick={() => triggerBlobDownload(content.blob, attachment.fileName)}
      >
        {STRINGS.attachments.download}
      </button>
      {attachment.kind !== 'video' ? (
        <img src={content.url} alt="" onError={() => onLoadError('load-failed')} />
      ) : videoNotShown ? (
        <p role="alert" className={styles.lightboxMessage}>
          {STRINGS.attachments.videoNotShown}
        </p>
      ) : (
        <video
          src={content.url}
          controls
          autoPlay
          playsInline
          // Without a decoder for the picture, some browsers play the sound and report no error.
          onLoadedData={(e) => setVideoNotShown(e.currentTarget.videoWidth === 0)}
          onError={() => setVideoNotShown(true)}
        />
      )}
    </>
  );
}
