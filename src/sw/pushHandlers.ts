/**
 * Service Worker push + notificationclick handlers (AC-648, AC-649,
 * AC-652). Wired into the bundled SW entry at
 * `src/sw/index.ts`.
 *
 * Scope is deliberately minimal:
 *   - No fetch/caching strategy, no offline support.
 *   - No periodic sync, no background fetch.
 *   - No analytics, no telemetry, no third-party network calls.
 *
 * The push surface only exists to make Web Push work — everything else
 * (binary attachment decryption) lives in `decryptHandler.ts` and is
 * wired in `index.ts` alongside these.
 */

/// <reference lib="webworker" />

import { BRANDING } from '@/config/brandingConfig';
import { openPageMessage } from './openPageMessage';

declare const self: ServiceWorkerGlobalScope;

interface PushPayload {
  title: string;
  body: string;
  url: string;
}

/**
 * Parse a push payload into `{ title, body, url }`. The server sends
 * JSON; if a push lands with no body or an unparseable body, fall back
 * to a generic notification so the user still sees *something*.
 */
function parsePayload(event: PushEvent): PushPayload {
  // The notification names the installation, so the name comes
  // from the branding config rather than a literal that drifts from it.
  const fallback: PushPayload = { title: BRANDING.appName, body: '', url: '/' };
  if (!event.data) return fallback;
  try {
    const data = event.data.json() as Partial<PushPayload>;
    return {
      title: typeof data.title === 'string' && data.title.length > 0 ? data.title : fallback.title,
      body: typeof data.body === 'string' ? data.body : fallback.body,
      url: typeof data.url === 'string' && data.url.length > 0 ? data.url : fallback.url,
    };
  } catch {
    const text = event.data.text();
    return { ...fallback, body: typeof text === 'string' ? text : '' };
  }
}

export function handlePush(event: PushEvent): void {
  const { title, body, url } = parsePayload(event);
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: '/favicon.svg',
      badge: '/favicon.svg',
      data: { url },
    }),
  );
}

export function handleNotificationClick(event: NotificationEvent): void {
  event.notification.close();
  const data = event.notification.data as { url?: unknown } | null;
  const targetUrl = (data && typeof data.url === 'string' && data.url) || '/';
  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });
      // The one used last comes first. A PDF preview is a nested one.
      const client = clients.find((c) => c.frameType !== 'nested');
      if (!client) {
        await self.clients.openWindow(targetUrl);
        return;
      }
      // Its `url` is where it was loaded, not what it shows now: the page
      // itself knows whether it has to go anywhere.
      client.postMessage(openPageMessage(targetUrl));
      await client.focus();
    })(),
  );
}
