/**
 * Upload CTA — photos/videos + documents, side-by-side groups so the
 * Beschriftung dropdown clearly belongs to documents only. Photos and
 * videos support multi-select (one dispatch per file).
 *
 * The "Foto aufnehmen" camera-capture affordance has moved to the
 * detail page's floating button in `ProjectDetailPage.tsx` — it's not
 * rendered here anymore. Progress and failures: `UploadBar`.
 */

import { useRef, useState } from 'react';
import { STRINGS } from '@/config/strings';
import {
  ATTACHMENT_LABELS,
  ATTACHMENT_MIME_WHITELIST,
  classifyKind,
  type AttachmentMime,
} from '@/domain/attachments';
import type { AttachmentKind, AttachmentLabel } from '@/domain/types';
import { useAttachmentStore } from '@/state/attachmentStore';
import { UnfinishedUploadsNotice } from './UnfinishedUploadsNotice';
import styles from './ProjectDetail.module.css';

interface UploadCtaProps {
  projectId: string;
}

const isBinary = (mime: AttachmentMime): boolean => classifyKind(mime) === 'binary';
const GALLERY_MIME_ACCEPT = ATTACHMENT_MIME_WHITELIST.filter((m) => !isBinary(m)).join(',');
const BINARY_MIME_ACCEPT = ATTACHMENT_MIME_WHITELIST.filter(isBinary).join(',');

// Document labels are the non-photo subset of the closed enum.
const BINARY_LABELS = ATTACHMENT_LABELS.filter((l) => l.value !== 'foto');

/** Only documents carry a chosen label (ui/project-detail.md §8.15.4). */
const LABEL_OF_KIND: Record<AttachmentKind, AttachmentLabel | null> = {
  photo: 'foto',
  video: 'sonstiges',
  binary: null,
};

export function UploadCta({ projectId }: UploadCtaProps) {
  const uploadFile = useAttachmentStore((s) => s.uploadFile);

  // Document label picker. Initialized to a sensible default; photos
  // and videos ignore it (`LABEL_OF_KIND`).
  const [binaryLabel, setBinaryLabel] = useState<AttachmentLabel>('sonstiges');
  const [dragActive, setDragActive] = useState(false);
  const dragDepth = useRef(0);
  const [validationError, setValidationError] = useState<string | null>(null);

  const isAllowedMime = (mime: string): boolean =>
    (ATTACHMENT_MIME_WHITELIST as readonly string[]).includes(mime);

  /** Uploads the files of one pick or drop and names those it refuses (AC-831). */
  const dispatchFiles = (files: File[]): void => {
    const refused = files.filter((file) => !isAllowedMime(file.type));
    setValidationError(
      refused.length > 0
        ? STRINGS.attachments.uploadFailureToast(
            refused.map((file) => file.name).join(', '),
            STRINGS.attachments.uploadMimeNotAllowed,
          )
        : null,
    );
    for (const file of files) {
      if (refused.includes(file)) continue;
      const kind = classifyKind(file.type);
      void uploadFile(projectId, file, {
        label: LABEL_OF_KIND[kind] ?? binaryLabel,
        hasThumbnail: kind !== 'binary',
      });
    }
  };

  const handlePhotoPick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    if (files.length === 0) return;
    dispatchFiles(files);
    e.target.value = '';
  };

  const handleBinaryPick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    dispatchFiles([file]);
    e.target.value = '';
  };

  const handleDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragDepth.current += 1;
    setDragActive(true);
  };

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragActive(false);
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragDepth.current = 0;
    setDragActive(false);
    const files = Array.from(e.dataTransfer.files ?? []);
    if (files.length === 0) return;
    dispatchFiles(files);
  };

  return (
    <section
      aria-label={STRINGS.attachments.upload}
      data-testid="project-detail-upload-cta"
      className={styles.uploadSection}
    >
      <h3 className={styles.regionHeading}>{STRINGS.attachments.upload}</h3>

      <UnfinishedUploadsNotice projectId={projectId} />

      <div
        className={`${styles.uploadDropZone}${dragActive ? ' ' + styles.uploadDropZoneActive : ''}`}
        data-testid="upload-drop-zone"
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <p className={styles.uploadDropHint}>{STRINGS.attachments.uploadDrop}</p>

        <div className={styles.uploadGroups}>
          {/* Photos and videos group — multi-select, no label picker. */}
          <div className={styles.uploadGroup} data-testid="upload-group-photos">
            <h4 className={styles.uploadGroupHeading}>{STRINGS.attachments.photoSectionTitle}</h4>
            <div className={styles.uploadGroupControls}>
              <label className={styles.fileLabel}>
                {STRINGS.attachments.uploadPickPhotos}
                <input
                  type="file"
                  data-testid="attachment-photo-input"
                  accept={GALLERY_MIME_ACCEPT}
                  multiple
                  onChange={handlePhotoPick}
                  className={styles.fileInput}
                />
              </label>
            </div>
          </div>

          {/* Documents group — label picker belongs to this block. */}
          <div className={styles.uploadGroup} data-testid="upload-group-binary">
            <h4 className={styles.uploadGroupHeading}>{STRINGS.attachments.binarySectionTitle}</h4>
            <div className={styles.uploadGroupControls}>
              <label className={styles.fileLabel}>
                {STRINGS.attachments.uploadPickBinary}
                <input
                  type="file"
                  data-testid="attachment-binary-input"
                  accept={BINARY_MIME_ACCEPT}
                  onChange={handleBinaryPick}
                  className={styles.fileInput}
                />
              </label>

              <label className={styles.labelWrapper}>
                <span>{STRINGS.attachments.uploadLabel}</span>
                <select
                  data-testid="upload-label-select"
                  value={binaryLabel}
                  onChange={(e) => setBinaryLabel(e.target.value as AttachmentLabel)}
                  className={styles.labelSelect}
                >
                  {BINARY_LABELS.map((l) => (
                    <option key={l.value} value={l.value}>
                      {l.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </div>
        </div>
      </div>

      {validationError && (
        <div className={styles.errorBanner} data-testid="upload-validation-banner" role="alert">
          <span>{validationError}</span>
          <button
            type="button"
            className={styles.dismissButton}
            onClick={() => setValidationError(null)}
            aria-label={STRINGS.attachments.uploadDismiss}
          >
            ×
          </button>
        </div>
      )}
    </section>
  );
}
