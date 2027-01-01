import type { PresignedUpload } from '@/api/client';
import { ConnectionLostError } from './uploadStall';

/**
 * PUT a blob to object storage using the presigned-PUT descriptor. The
 * descriptor's `headers` (Content-Type + Content-Length + Content-MD5 +
 * the `x-amz-meta-*` format-version metadata) are signed by SigV4; the
 * browser sends them verbatim, the storage provider verifies the signature,
 * then verifies Content-MD5 against the received bytes (`BadDigest` on
 * mismatch).
 *
 * `Content-Length` is in the descriptor for transparency but stripped from
 * the request headers: the browser refuses an explicit value and computes it
 * from the body, whose size went into the init call.
 *
 * XMLHttpRequest, because `fetch` does not report the bytes sent (#1530).
 *
 * Resolves to the HTTP status. Rejects with a `ConnectionLostError` when storage
 * never answered, with an `AbortError` once `signal` fires.
 */
export function putPresigned(
  descriptor: PresignedUpload,
  body: Blob,
  signal: AbortSignal,
  onSent: (bytes: number) => void,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('PUT', descriptor.url);
    for (const [name, value] of Object.entries(descriptor.headers)) {
      if (name.toLowerCase() !== 'content-length') request.setRequestHeader(name, value);
    }
    request.upload.addEventListener('progress', (event) => onSent(event.loaded));
    request.addEventListener('load', () => resolve(request.status));
    request.addEventListener('error', () => reject(new ConnectionLostError()));
    request.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    signal.addEventListener('abort', () => request.abort());
    request.send(body);
  });
}
