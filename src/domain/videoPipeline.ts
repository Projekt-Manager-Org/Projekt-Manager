/**
 * Client-side pipeline for a picked video (ui/project-detail.md §8.15.4): what
 * `imagePipeline.ts` is for a photo.
 */

import type { ProcessedUpload } from './imagePipeline';

/** `videoProcessing.ts`, which the caller loads on demand. */
export type ShrinkVideo = (
  file: Blob,
  signal: AbortSignal,
  onProgress: (share: number) => void,
) => Promise<Blob>;

/** `videoProcessing.ts`, which the caller loads on demand. */
export type EncodeVideoThumbnail = (file: Blob, signal: AbortSignal) => Promise<Blob | null>;

/** The two operations of the video code, loaded as one on-demand chunk. */
export interface VideoProcessing {
  shrink: ShrinkVideo;
  thumbnail: EncodeVideoThumbnail;
}

/** A video that never loads must not hold up its upload. */
const THUMBNAIL_TIMEOUT_MS = 10_000;

/**
 * The video as it is uploaded: shrunk (AC-918), or as picked where the browser
 * cannot shrink it (AC-920).
 */
export async function runVideoPipeline(
  file: File,
  processing: VideoProcessing,
  signal: AbortSignal,
  onProgress: (share: number) => void,
): Promise<ProcessedUpload> {
  let original: Blob = file;
  try {
    original = await processing.shrink(file, signal, onProgress);
  } catch (err) {
    if (!signal.aborted) warn('not shrunk, continuing with the file as picked', file, err);
  }
  let thumbnail: Blob | null = null;
  if (!signal.aborted) {
    try {
      thumbnail = await thumbnailWithDeadline(processing.thumbnail, original, signal);
    } catch (err) {
      if (!signal.aborted) warn('no thumbnail, continuing without', file, err);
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

/** The upload goes on without a thumbnail even if its decoder never answers. */
async function thumbnailWithDeadline(
  encode: EncodeVideoThumbnail,
  file: Blob,
  uploadSignal: AbortSignal,
): Promise<Blob | null> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, THUMBNAIL_TIMEOUT_MS);
  uploadSignal.addEventListener('abort', abort);
  const aborted = new Promise<never>((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(new Error('video did not load')));
  });
  try {
    return await Promise.race([encode(file, controller.signal), aborted]);
  } finally {
    clearTimeout(timer);
    uploadSignal.removeEventListener('abort', abort);
  }
}
