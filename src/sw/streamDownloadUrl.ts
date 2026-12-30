/**
 * Same-origin URL under which the Service Worker serves a stream the
 * page handed it, as a file download (ADR-0024 § Bulk download). Shared
 * by the page (`streamDownload.ts`) and the SW (`streamDownloadHandler.ts`).
 */

import { STREAM_DOWNLOAD_PREFIX } from '@/config/syntheticOrigin';

/** Page → SW message types. */
export const STREAM_DOWNLOAD_MESSAGE = 'stream-download';
export const STREAM_DOWNLOAD_KEEPALIVE = 'stream-download-keepalive';

export function streamDownloadUrl(id: string): string {
  return `${STREAM_DOWNLOAD_PREFIX}${id}`;
}

/**
 * The download id of a stream-download URL, or null for any other path.
 * Ids are UUIDs, so the path segment is used as is: nothing to decode,
 * nothing that can throw before the SW answers.
 */
export function streamDownloadIdOf(url: URL): string | null {
  if (!url.pathname.startsWith(STREAM_DOWNLOAD_PREFIX)) return null;
  return url.pathname.slice(STREAM_DOWNLOAD_PREFIX.length) || null;
}
