/**
 * Service Worker entry — single bundled artifact at `/sw.js`.
 *
 * Four surfaces in one worker:
 *   - Push + notificationclick (pushHandlers.ts) — Web Push, iter-8.
 *   - Synthetic-origin fetch intercept on `/encrypted-storage/*`
 *     (decryptHandler.ts) — binary attachment decryption, iter-9, ADR-0024
 *     §Service-Worker decryption.
 *   - Streamed downloads on `/stream-download/*` (streamDownloadHandler.ts)
 *     — the page hands over an archive stream, the SW serves it as a file.
 *   - Opening the app (openAppHandler.ts) — says so when the server does not
 *     answer.
 *
 * Lifecycle: skipWaiting + clients.claim so a freshly-deployed SW
 * controls open tabs without a second reload — same behavior as the
 * iter-8 standalone worker.
 */

/// <reference lib="webworker" />

import { STREAM_DOWNLOAD_PREFIX, SYNTHETIC_ORIGIN_PREFIX } from '@/config/syntheticOrigin';
import { handleEncryptedStorageRequest } from './decryptHandler';
import { handleOpenApp } from './openAppHandler';
import { handlePush, handleNotificationClick } from './pushHandlers';
import {
  acceptStreamDownload,
  handleStreamDownloadRequest,
  streamDownloadOf,
} from './streamDownloadHandler';
import { STREAM_DOWNLOAD_MESSAGE } from './streamDownloadUrl';

declare const self: ServiceWorkerGlobalScope;

const API_PREFIX = '/api/';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith(SYNTHETIC_ORIGIN_PREFIX)) {
    event.respondWith(handleEncryptedStorageRequest(event.request));
    return;
  }
  if (url.pathname.startsWith(STREAM_DOWNLOAD_PREFIX)) {
    event.respondWith(handleStreamDownloadRequest(event.request));
    return;
  }
  // Firefox sends the export's download link here as a navigation too.
  if (event.request.mode === 'navigate' && !url.pathname.startsWith(API_PREFIX)) {
    event.respondWith(handleOpenApp(event.request));
  }
});

// A keep-alive message needs no handling: receiving it restarts the SW's
// idle timer, so Firefox does not stop it mid-download.
self.addEventListener('message', (event) => {
  if ((event.data as { type?: unknown } | null)?.type !== STREAM_DOWNLOAD_MESSAGE) return;
  const download = streamDownloadOf(event.data);
  if (!download) return;
  acceptStreamDownload(download);
  // Ack: the page opens the download URL only once the stream is registered.
  event.ports[0]?.postMessage(download.id);
});

self.addEventListener('push', handlePush);
self.addEventListener('notificationclick', handleNotificationClick);
