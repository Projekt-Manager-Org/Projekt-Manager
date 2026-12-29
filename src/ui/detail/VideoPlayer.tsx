/**
 * Plays a video in the gallery's lightbox (AC-921). It is loaded as a whole
 * first: the Service Worker decrypts whole files (ADR-0024), and a player
 * needs parts of one to jump in it.
 */

import { useEffect, useState } from 'react';
import { STRINGS } from '@/config/strings';
import { loadErrorOf, type AttachmentLoadError } from '@/sw/syntheticOrigin';
import { triggerBlobDownload } from '@/ui/utils/downloadFile';
import styles from './ProjectDetail.module.css';

interface VideoPlayerProps {
  src: string;
  fileName: string;
  onLoadError: (error: AttachmentLoadError) => void;
}

export function VideoPlayer({ src, fileName, onLoadError }: VideoPlayerProps) {
  const [video, setVideo] = useState<{ blob: Blob; url: string } | null>(null);
  const [notShown, setNotShown] = useState(false);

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
        setVideo({ blob, url });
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

  if (!video) {
    return (
      <p role="status" className={styles.lightboxMessage}>
        {STRINGS.ui.loading}
      </p>
    );
  }
  if (notShown) {
    return (
      <div className={styles.lightboxMessage}>
        <p role="alert">{STRINGS.attachments.videoNotShown}</p>
        <button
          type="button"
          className={styles.downloadButton}
          onClick={() => triggerBlobDownload(video.blob, fileName)}
        >
          {STRINGS.attachments.download}
        </button>
      </div>
    );
  }
  return (
    <video
      src={video.url}
      controls
      autoPlay
      playsInline
      // Without a decoder for the picture, some browsers play the sound and report no error.
      onLoadedData={(e) => setNotShown(e.currentTarget.videoWidth === 0)}
      onError={() => setNotShown(true)}
    />
  );
}
