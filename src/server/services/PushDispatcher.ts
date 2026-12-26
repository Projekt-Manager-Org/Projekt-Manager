/**
 * Push dispatcher — ADR-0023.
 *
 * Interface + no-op fallback. The real `web-push` transport lives in
 * the sibling `WebPushDispatcher.ts` and is selected by `buildApp`
 * when start.ts passes it VAPID material (the push feature is enabled,
 * AC-230); otherwise the composition falls back to the
 * `noopPushDispatcher` exported here (also what tests get, since they
 * pass none).
 *
 * Key generation — operators mint a keypair with
 *   npx web-push generate-vapid-keys --json
 * and persist the public/private into the deploy environment. The server
 * NEVER generates keys at runtime — doing so would rotate subscriptions
 * away on every restart.
 *
 * A `410 Gone` / `404 Not Found` response from the push endpoint means
 * the subscription is permanently dead; the dispatcher returns
 * `'gone'` and the caller prunes the subscription row.
 */

import type { Database } from '../db/connection.js';
import { deletePushSubscriptionById } from '../repositories/pushSubscription.js';
import { formatErrorChain } from '../format-error-chain.js';

export interface PushSubscriptionTarget {
  id: string;
  userId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

export type PushDispatchStatus = 'ok' | 'gone' | 'error';

/** `error` is the reason, for the log: never the endpoint, its keys or the payload. */
export type PushSendResult = { status: 'ok' | 'gone' } | { status: 'error'; error: string };

export type PushDispatchResult = { subscriptionId: string } & PushSendResult;

/**
 * Transport abstraction. A production implementation calls
 * `web-push.sendNotification`; the default noop records attempts and
 * always returns 'ok' so tests can assert recipient resolution without
 * a real browser-side endpoint.
 */
export interface PushDispatcher {
  send(target: PushSubscriptionTarget, payload: PushPayload): Promise<PushSendResult>;
}

/**
 * Wire-format payload sent through the push transport (web-push) and
 * read by the service worker (`src/sw/pushHandlers.ts`, bundled into
 * `dist/sw.js`). The service worker
 * surfaces `title` / `body` / `url` to the user; `eventClass` and
 * `auditEntryId` are diagnostic aids visible in browser devtools and
 * useful for any future click-routing or telemetry.
 *
 * AC-648, AC-649 and AC-652 pin title/body/url as user-facing strings — the publisher
 * composes them via `pushPayloadComposer` before dispatch.
 */
export interface PushPayload {
  title: string;
  body: string;
  url: string;
  eventClass: string;
  auditEntryId: string | null;
}

/** No-op dispatcher used in tests and when VAPID keys are absent. */
export const noopPushDispatcher: PushDispatcher = {
  async send(_target, _payload) {
    return { status: 'ok' };
  },
};

/**
 * Deliver the payload to every device at once, then prune the dead ones
 * (410/404). Returns the per-device results; the publisher logs the failed ones.
 */
export async function deliverToDevices(
  db: Database,
  dispatcher: PushDispatcher,
  devices: readonly PushSubscriptionTarget[],
  payload: PushPayload,
): Promise<PushDispatchResult[]> {
  const results = await Promise.all(
    devices.map(async (device): Promise<PushDispatchResult> => {
      try {
        return { subscriptionId: device.id, ...(await dispatcher.send(device, payload)) };
      } catch (err) {
        return { subscriptionId: device.id, status: 'error', error: formatErrorChain(err) };
      }
    }),
  );

  const dead = devices.filter((_, i) => results[i]!.status === 'gone');
  if (dead.length > 0) {
    await db.transaction(async (tx) => {
      for (const device of dead) await deletePushSubscriptionById(tx, device.userId, device.id);
    });
  }

  return results;
}
