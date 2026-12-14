/**
 * Service Worker half of a streamed download (ADR-0024 § Bulk download).
 *
 * The page builds the archive and transfers its `ReadableStream` here
 * (`acceptStreamDownload`), then opens `streamDownloadUrl(id)`. The SW
 * answers that request once with the stream as an attachment, so the
 * browser writes it to disk as it arrives: memory holds one file at a
 * time, not the archive. A stream that fails fails the download
 * (AC-806); a cancelled download cancels the stream back to the page.
 */

/// <reference lib="webworker" />

import { streamDownloadIdOf } from './streamDownloadUrl';

export interface StreamDownload {
  id: string;
  fileName: string;
  stream: ReadableStream<Uint8Array>;
}

/** Handed-over streams awaiting their one request. */
const PENDING = new Map<string, Omit<StreamDownload, 'id'>>();

export function acceptStreamDownload({ id, fileName, stream }: StreamDownload): void {
  PENDING.set(id, { fileName, stream });
}

/** Validates a page message at the SW boundary; null for anything else. */
export function streamDownloadOf(data: unknown): StreamDownload | null {
  if (typeof data !== 'object' || data === null) return null;
  const { id, fileName, stream } = data as Record<string, unknown>;
  if (typeof id !== 'string' || id.length === 0) return null;
  if (typeof fileName !== 'string' || fileName.length === 0) return null;
  if (!(stream instanceof ReadableStream)) return null;
  return { id, fileName, stream: stream as ReadableStream<Uint8Array> };
}

export function handleStreamDownloadRequest(request: Request): Response {
  const id = streamDownloadIdOf(new URL(request.url));
  const entry = id === null ? undefined : PENDING.get(id);
  if (id === null || !entry) return new Response(null, { status: 404 });
  PENDING.delete(id);
  return new Response(entry.stream, {
    headers: {
      'Content-Type': 'application/zip',
      'Content-Disposition': attachmentDisposition(entry.fileName),
      'Cache-Control': 'no-store',
    },
  });
}

/** RFC 6266: an ASCII `filename` fallback, the exact name as RFC 5987 `filename*`. */
function attachmentDisposition(fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]|["\\]/g, '_');
  const encoded = encodeURIComponent(fileName).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
