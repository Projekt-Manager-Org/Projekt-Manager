/**
 * Page half of a streamed download (ADR-0024 § Bulk download; SW half:
 * `streamDownloadHandler.ts`). Transfers the stream to the controlling
 * Service Worker, waits for its ack, then opens the download URL in a
 * hidden iframe: the SW answers it as an attachment, so the browser saves
 * it as it streams and the page stays put.
 *
 * Resolves once the Service Worker holds the stream and the download URL
 * is opened; the stream's end, failure or cancel reaches its producer
 * through the stream itself.
 */

import {
  STREAM_DOWNLOAD_KEEPALIVE,
  STREAM_DOWNLOAD_MESSAGE,
  streamDownloadUrl,
} from './streamDownloadUrl';

/**
 * Below Firefox's 30 s Service Worker idle timeout: a message from the
 * page restarts it, so the worker feeding a long download is not stopped.
 */
const KEEPALIVE_INTERVAL_MS = 10_000;

/**
 * A worker that does not ack within this time cannot serve the download
 * (e.g. a pre-deploy worker without the handler): fail, so the user sees
 * a message instead of nothing (AC-806).
 */
const ACK_TIMEOUT_MS = 10_000;

export async function saveStreamAsDownload(
  stream: ReadableStream<Uint8Array>,
  fileName: string,
): Promise<void> {
  const worker = navigator.serviceWorker?.controller;
  if (!worker) throw new Error('stream download: page is not Service-Worker-controlled');

  // The SW receives the readable side of an identity stream; the page pipes
  // into it only after the ack, so a failed handover leaves nothing running
  // and `stream` unlocked for the caller to cancel.
  const relay = new TransformStream<Uint8Array, Uint8Array>();
  const id = crypto.randomUUID();
  const channel = new MessageChannel();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const registered = new Promise<void>((resolve, reject) => {
    channel.port1.onmessage = () => resolve();
    timer = setTimeout(
      () => reject(new Error('stream download: Service Worker did not acknowledge')),
      ACK_TIMEOUT_MS,
    );
  });
  try {
    worker.postMessage({ type: STREAM_DOWNLOAD_MESSAGE, id, fileName, stream: relay.readable }, [
      relay.readable as unknown as Transferable,
      channel.port2,
    ]);
    await registered;
  } catch (err) {
    void relay.writable.abort(err).catch(() => {});
    throw err;
  } finally {
    clearTimeout(timer);
    channel.port1.close();
  }

  // Stop the keep-alive and drop the iframe only when the download ends —
  // complete, failed or cancelled: removing it earlier may cancel it.
  const iframe = document.createElement('iframe');
  iframe.hidden = true;
  const keepAlive = setInterval(
    () => worker.postMessage({ type: STREAM_DOWNLOAD_KEEPALIVE }),
    KEEPALIVE_INTERVAL_MS,
  );
  stream
    .pipeTo(relay.writable)
    .catch(() => {
      // The producer learns of failure or cancel through its own stream.
    })
    .finally(() => {
      clearInterval(keepAlive);
      iframe.remove();
    });

  iframe.src = streamDownloadUrl(id);
  document.body.appendChild(iframe);
}
