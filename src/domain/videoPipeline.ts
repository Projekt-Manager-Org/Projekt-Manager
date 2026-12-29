/**
 * Client-side pipeline for a picked video (ui/project-detail.md §8.15.4): what
 * `imagePipeline.ts` is for a photo.
 */

import { ATTACHMENT_PIPELINE } from '@/config/attachmentPipeline';
import { encodeWebp, type ProcessedUpload } from './imagePipeline';

/** `videoShrink.ts`, which the caller loads on demand. */
export type ShrinkVideo = (
  file: Blob,
  signal: AbortSignal,
  onProgress: (share: number) => void,
) => Promise<Blob>;

/** A video that never loads must not hold up its upload. */
const THUMBNAIL_TIMEOUT_MS = 10_000;

/**
 * The video as it is uploaded: shrunk (AC-918), or as picked where the browser
 * cannot shrink it (AC-920).
 */
export async function runVideoPipeline(
  file: File,
  shrink: ShrinkVideo,
  signal: AbortSignal,
  onProgress: (share: number) => void,
): Promise<ProcessedUpload> {
  let original: Blob = file;
  try {
    original = await shrink(file, signal, onProgress);
  } catch (err) {
    if (!signal.aborted) warn('not shrunk, continuing with the file as picked', file, err);
  }
  let thumbnail: Blob | null = null;
  if (!signal.aborted) {
    try {
      thumbnail = await encodeVideoThumbnail(original);
    } catch (err) {
      warn('no thumbnail, continuing without', file, err);
    }
  }
  return { original, thumbnail, mimeType: file.type, sizeBytes: original.size };
}

function warn(what: string, file: File, err: unknown): void {
  console.warn(`[videoPipeline] ${what}`, {
    fileName: file.name,
    fileSize: file.size,
    error: err instanceof Error ? `${err.name}: ${err.message}` : err,
  });
}

/** A frame from the start of the video. */
async function encodeVideoThumbnail(blob: Blob): Promise<Blob | null> {
  const url = URL.createObjectURL(blob);
  const video = document.createElement('video');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('video did not load')), THUMBNAIL_TIMEOUT_MS);
      video.onerror = () => reject(new Error('video decode failed'));
      // The very first frame can be black.
      video.onloadeddata = () => {
        video.currentTime = Math.min(0.1, video.duration / 2 || 0);
      };
      video.onseeked = () => resolve();
      video.src = url;
    });
    // It has sound only, or no decoder for its picture.
    if (video.videoWidth === 0) throw new Error('video has no picture');
    return await encodeWebp(
      video,
      video.videoWidth,
      video.videoHeight,
      ATTACHMENT_PIPELINE.thumbnailMaxDimension,
      ATTACHMENT_PIPELINE.thumbnailQuality,
    );
  } finally {
    clearTimeout(timer);
    // Frees the decoder, of which a phone has few.
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  }
}
