/**
 * Photo gallery — ready photos and videos rendered via the synthetic-origin
 * Service-Worker decrypt path (ADR-0024, ui/project-detail.md §8.15.4).
 *
 * Each `<img src>` points at `/encrypted-storage/<projectId>/<id>.thumbnail`;
 * the SW intercepts, calls `download-url`, fetches ciphertext, decrypts,
 * and serves plaintext bytes. The component never calls `download-url`
 * itself — that is the SW's job (AC-416).
 *
 * Failure-mode placeholders (AC-436), distinguished by the `data-sw-error-code`
 * header of the SW's response:
 *   - `OBJECT_ABSENT` → `"Datei fehlt"`
 *   - `DEK_UNWRAP_FAILED` → `"Schlüssel nicht verfügbar"`
 *   - no code (SW not controlling the page, generic SW failure) →
 *     `"Datei konnte nicht geladen werden"`
 *
 * List fetching goes through the attachment store; this component is a
 * thin renderer.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { STRINGS } from '@/config/strings';
import { ATTACHMENT_CONFIG } from '@/config/attachmentConfig';
import type { Attachment } from '@/domain/types';
import { canDeleteAttachment } from '@/domain/attachments';
import { useEscapeKey } from '@/hooks/useEscapeKey';
import { useAttachmentStore } from '@/state/attachmentStore';
import { useAuthStore } from '@/state/authStore';
import { useConfirmStore } from '@/state/confirmStore';
import { formatDateDE } from '@/domain/dateFormat';
import { loadErrorOf, synthAttachmentUrl, type AttachmentLoadError } from '@/sw/syntheticOrigin';
import { AttachmentListLoadError } from './AttachmentListLoadError';
import { VideoPlayer } from './VideoPlayer';
import styles from './ProjectDetail.module.css';

interface PhotoGalleryProps {
  projectId: string;
  /** Archived project — suppresses the per-row delete control. */
  archived?: boolean;
}

type RowError = AttachmentLoadError;

/**
 * The placeholder that replaces a thumbnail (AC-436); delete stays available
 * on each. `load-failed` is no verdict: `controllerchange` or the next mount
 * re-probes.
 */
const PLACEHOLDERS: Record<RowError, { label: string; testIdPrefix: string }> = {
  'object-absent': { label: STRINGS.attachments.fileMissing, testIdPrefix: 'photo-missing' },
  'key-unavailable': {
    label: STRINGS.attachments.keyUnavailable,
    testIdPrefix: 'photo-key-unavailable',
  },
  'load-failed': { label: STRINGS.attachments.loadFailed, testIdPrefix: 'photo-load-failed' },
};

/**
 * An `<img>` error event carries no cause: request the URL again to read the
 * SW's code off the response.
 */
async function readLoadError(src: string): Promise<RowError> {
  try {
    return loadErrorOf(await fetch(src));
  } catch {
    return 'load-failed';
  }
}

export function PhotoGallery({ projectId, archived = false }: PhotoGalleryProps) {
  // Select the raw per-project slice then filter inline so the
  // selector output is referentially stable across renders — a new
  // filtered array each render confuses Zustand's snapshot cache and
  // triggers React's "getSnapshot should be cached" warning.
  const rows = useAttachmentStore((s) => s.byProject[projectId]);
  const photos = useMemo<Attachment[]>(
    () => (rows ?? []).filter((a) => a.status === 'ready' && a.kind !== 'binary'),
    [rows],
  );
  const fetchForProject = useAttachmentStore((s) => s.fetchForProject);
  const loadFailed = useAttachmentStore((s) => s.loadErrorByProject[projectId] !== undefined);
  const hideAttachment = useAttachmentStore((s) => s.hideAttachment);
  const authUser = useAuthStore((s) => s.authUser);

  const handleDelete = async (photo: Attachment) => {
    const ok = await useConfirmStore.getState().request(STRINGS.attachments.deleteConfirmMessage, {
      title: STRINGS.attachments.deleteConfirmTitle,
    });
    if (!ok) return;
    await hideAttachment(projectId, photo.id);
  };

  // Per-row error state, set by `<img onError>`; the next mount re-probes.
  const [rowErrors, setRowErrors] = useState<Record<string, RowError>>({});
  const [lightbox, setLightbox] = useState<{
    url: string;
    photo: Attachment;
    error?: RowError;
  } | null>(null);
  // Focus-restore target: the thumbnail button that opened the lightbox.
  // Captured at open-time; restored when the lightbox closes so keyboard
  // users don't get dropped at document root.
  const lightboxOpenerRef = useRef<HTMLElement | null>(null);
  const lightboxRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    void fetchForProject(projectId);
  }, [fetchForProject, projectId]);

  // Drop the errors of photos that left the list. React's documented
  // "adjust state on prop change during render" pattern (https://react.dev/reference/react/useState#storing-information-from-previous-renders);
  // an effect-based reset would re-render once, then setState, then
  // re-render again — wasted work flagged by `react-hooks/set-state-in-effect`.
  const [prevPhotos, setPrevPhotos] = useState(photos);
  if (prevPhotos !== photos) {
    setPrevPhotos(photos);
    const ids = new Set(photos.map((p) => p.id));
    setRowErrors((prev) => {
      let changed = false;
      const next: Record<string, RowError> = {};
      for (const [id, err] of Object.entries(prev)) {
        if (ids.has(id)) {
          next[id] = err;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }

  // A thumbnail requested before the SW controlled the page (first
  // visit) failed without a verdict; retry once the SW takes control.
  useEffect(() => {
    const sw = navigator.serviceWorker;
    if (!sw) return;
    const retryLoadFailed = () =>
      setRowErrors((prev) => {
        const next = Object.fromEntries(
          Object.entries(prev).filter(([, err]) => err !== 'load-failed'),
        );
        return Object.keys(next).length === Object.keys(prev).length ? prev : next;
      });
    sw.addEventListener('controllerchange', retryLoadFailed);
    return () => sw.removeEventListener('controllerchange', retryLoadFailed);
  }, []);

  const handleImgError = async (photoId: string, src: string) => {
    // Set before the request below, so a `controllerchange` during it still
    // retries the thumbnail.
    setRowErrors((prev) => ({ ...prev, [photoId]: 'load-failed' }));
    const error = await readLoadError(src);
    if (error === 'load-failed') return;
    setRowErrors((prev) => ({ ...prev, [photoId]: error }));
  };

  const handleOpenLightbox = (photo: Attachment, trigger: HTMLElement | null): void => {
    // Capture the trigger so focus can return on close.
    lightboxOpenerRef.current = trigger;
    setLightbox({ url: synthAttachmentUrl(projectId, photo.id, 'original'), photo });
  };

  const handleLightboxError = async (src: string): Promise<void> => {
    const error = await readLoadError(src);
    // The user may have closed the lightbox, or opened another photo, meanwhile.
    setLightbox((current) => (current?.url === src ? { ...current, error } : current));
  };

  const showVideoError = useCallback((error: RowError): void => {
    setLightbox((current) => current && { ...current, error });
  }, []);

  const closeLightbox = useCallback((): void => {
    setLightbox(null);
  }, []);

  // Esc-to-close via the shared, stack-aware escape registry — so a
  // lightbox opened over a modal dismisses only the lightbox.
  useEscapeKey(closeLightbox, Boolean(lightbox));

  // Focus management: pull focus into the lightbox on open, restore it
  // to the trigger on close.
  useEffect(() => {
    if (!lightbox) {
      const opener = lightboxOpenerRef.current;
      if (opener && typeof opener.focus === 'function') {
        opener.focus();
      }
      lightboxOpenerRef.current = null;
      return;
    }
    lightboxRef.current?.focus();
  }, [lightbox]);

  /**
   * Accessible label for the thumbnail button. AC-image is the filename,
   * which is noise for screen-reader users. Prefer the date (human-readable)
   * and fall back to the German label; the filename is suppressed.
   */
  const thumbButtonLabel = (photo: Attachment): string => {
    const dateText = formatDateDE(photo.createdAt);
    return `${STRINGS.attachments.photoGallery} — ${dateText}`;
  };

  return (
    <section
      aria-label={STRINGS.attachments.photoGallery}
      data-testid="project-detail-photos"
      className={styles.photoSection}
    >
      <h3 className={styles.regionHeading}>{STRINGS.attachments.photoGallery}</h3>
      {loadFailed ? (
        <AttachmentListLoadError projectId={projectId} />
      ) : photos.length === 0 ? (
        <div className={styles.emptyState}>{STRINGS.ui.noResults}</div>
      ) : (
        <ul className={styles.photoGrid}>
          {photos.map((photo) => {
            const error = rowErrors[photo.id];
            const canDelete =
              authUser !== null &&
              !archived &&
              canDeleteAttachment(photo, authUser, ATTACHMENT_CONFIG.workerSelfDeleteGraceMinutes);
            const thumbSrc = synthAttachmentUrl(projectId, photo.id, 'thumbnail');
            return (
              <li key={photo.id} className={styles.photoItem} data-testid="attachment-thumbnail">
                {error ? (
                  <div
                    className={styles.photoMissing}
                    data-testid={`${PLACEHOLDERS[error].testIdPrefix}-${photo.id}`}
                  >
                    {PLACEHOLDERS[error].label}
                  </div>
                ) : (
                  <button
                    type="button"
                    className={styles.photoThumb}
                    data-testid={`photo-thumb-${photo.id}`}
                    aria-label={thumbButtonLabel(photo)}
                    onClick={(e) => handleOpenLightbox(photo, e.currentTarget as HTMLElement)}
                  >
                    {/* alt="" because the button's aria-label carries the
                        accessible name; a non-empty alt would double-announce.
                        The SW intercepts this `<img>`'s ciphertext fetch and
                        returns plaintext bytes through the Fetch response. */}
                    {/* Where a video was picked, it may have had no decodable picture. */}
                    {(photo.kind === 'photo' || photo.hasThumbnail) && (
                      <img
                        src={thumbSrc}
                        alt=""
                        onError={() => void handleImgError(photo.id, thumbSrc)}
                      />
                    )}
                    {photo.kind === 'video' && (
                      <span className={styles.videoSign} aria-hidden="true">
                        ▶{!photo.hasThumbnail && ` ${formatDateDE(photo.createdAt)}`}
                      </span>
                    )}
                  </button>
                )}
                {canDelete && (
                  <button
                    type="button"
                    data-testid="attachment-delete"
                    className={styles.deleteButton}
                    onClick={() => void handleDelete(photo)}
                    aria-label={STRINGS.ui.delete}
                  >
                    {STRINGS.ui.delete}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {lightbox && (
        <div
          ref={lightboxRef}
          className={styles.lightbox}
          data-testid="photo-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={STRINGS.attachments.photoGallery}
          // Negative-tab-index makes the container programmatically
          // focusable so the open-effect can pull focus inside; Tab
          // cycles through the close button and wraps within the container.
          tabIndex={-1}
        >
          <button
            type="button"
            className={styles.previewClose}
            onClick={closeLightbox}
            aria-label={STRINGS.ui.close}
            data-testid="photo-lightbox-close"
          >
            ×
          </button>
          {lightbox.error ? (
            <p role="alert" className={styles.lightboxMessage}>
              {PLACEHOLDERS[lightbox.error].label}
            </p>
          ) : lightbox.photo.kind === 'video' ? (
            <VideoPlayer
              src={lightbox.url}
              fileName={lightbox.photo.fileName}
              onLoadError={showVideoError}
            />
          ) : (
            <img src={lightbox.url} alt="" onError={() => void handleLightboxError(lightbox.url)} />
          )}
        </div>
      )}
    </section>
  );
}
