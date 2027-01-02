/**
 * Realtime invalidation event bus over the browser-native `EventSource`.
 *
 * Per ADR-0025 the client opens a single multiplexed SSE connection to
 * `/api/events`; consumers subscribe by event name, not by stream. The
 * payload is an invalidation hint (the server frame's `data` is unused
 * by handlers) — the consumer refetches via the gated read endpoint
 * after the handler fires.
 *
 * Lifecycle posture:
 *   - One EventSource per tab (ADR-0025 connection-model pin). All
 *     handlers, regardless of event name, share the same underlying
 *     connection. Opening a separate EventSource per handler would
 *     multiply server-side connections without any benefit.
 *   - Lazily created on first `onSseEvent` call; closed when the last
 *     subscriber unsubscribes. The next subscribe rebuilds it. This
 *     keeps the connection cost zero when no UI surface is mounted.
 *   - WHATWG `EventSource` reconnects on transport failure at the
 *     implementation-defined reconnection time the spec mandates
 *     (overridable by the server's `retry:` field, not used here).
 *     A non-200 answer to that reconnect — the proxy's 502 while the
 *     app restarts, or a 401 after the session was revoked — moves the
 *     source to CLOSED for good. The client then checks the session
 *     with growing delays; once it is confirmed, a fresh source opens.
 *     A subscribe meanwhile opens it at once.
 *   - Without a signal nothing fails, it hangs. An attempt to connect, and
 *     an open source between two signs of life, each have a time limit;
 *     past it the source is dropped and recovered like a closed one.
 *   - Once the page has been without a connection, or not caught up
 *     after one, for too long, `connectionStore` holds since when (AC-969).
 *   - No replay (ADR-0025): every open but one at the first attempt of
 *     a subscription lifetime runs each handler once, so every view
 *     refetches what changed while the connection was down. It checks
 *     the session first: tabs share the cookie, so a refetch could load
 *     the data of someone who signed in elsewhere (AC-885).
 *   - Same-origin only — cookies ride along automatically. Do not
 *     pass `withCredentials: true` (it is for cross-origin only and
 *     causes a CORS preflight that the server is not configured for).
 */

import { HEARTBEAT } from '@/config/sseEvents';
import { unansweredRequests } from '@/api/client';
import { useAuthStore } from '@/state/authStore';
import { useConnectionStore } from '@/state/connectionStore';

const SSE_URL = '/api/events';
const RECOVERY_DELAY_MIN_MS = 1_000;
const RECOVERY_DELAY_MAX_MS = 5_000; // with the session check's limit inside AC-682's 30 s
const CONNECT_LIMIT_MS = 10_000;
const SILENCE_LIMIT_MS = 30_000; // the server's heartbeat comes at least every 25 s
const NOTICE_AFTER_MS = 55_000; // within AC-969's minute; leaves a deploy 30 s after the last heartbeat
const WATCH_INTERVAL_MS = 1_000;
const ASLEEP_AFTER_MS = 5_000;
const WOKEN_GRACE_MS = 10_000;

/** A handler that refetches returns the promise: the page has caught up once all are answered. */
type SseHandler = () => void | Promise<unknown>;

let source: EventSource | null = null;
const handlersByEvent = new Map<string, Set<SseHandler>>();
const listenersByEvent = new Map<string, (e: MessageEvent) => void>();
/** False from a loss of the connection until every handler's refetch is answered. */
let isCaughtUp = true;
/** The last sign of life while the page was caught up. */
let connectedUntil = 0;
/** Counts the losses: a refetch from before the last one proves nothing. */
let losses = 0;
/** When the source counts as dead unless it gives a sign of life. */
let signDueAt = 0;
let noticeDueAt = 0;
let watchTimer: ReturnType<typeof setInterval> | null = null;
let watchedAt = 0;
/** A reconnect waits for its session check, after which every handler runs. */
let checkingReopened = false;
let recoveryTimer: ReturnType<typeof setTimeout> | null = null;
let recoveryDelayMs = RECOVERY_DELAY_MIN_MS;

function ensureSource(): EventSource {
  // A source that closed for good was dropped by its `error` listener
  // below, so a cached one is always live.
  if (source) return source;
  cancelRecovery();
  const opened = new EventSource(SSE_URL);
  source = opened;
  checkingReopened = false;
  signDueAt = Date.now() + CONNECT_LIMIT_MS;
  source.addEventListener('open', () => {
    noteSignOfLife();
    if (!isCaughtUp) void refetchOnceChecked();
  });
  source.addEventListener(HEARTBEAT, noteSignOfLife);
  // A CLOSED source never reconnects on its own: drop it and recover.
  source.addEventListener('error', () => {
    if (opened.readyState === EventSource.CLOSED) {
      dropSource();
      return;
    }
    noteLoss();
    // The browser may try again and again, with ever longer pauses.
    signDueAt = Math.min(signDueAt, Date.now() + CONNECT_LIMIT_MS);
  });
  // Re-attach DOM listeners to the newly created source for every
  // event name we already track: a resubscribe after the last
  // unsubscribe, and a source reopened after a terminal close.
  for (const eventName of handlersByEvent.keys()) {
    attachDomListener(source, eventName);
  }
  return source;
}

function dropSource(): void {
  noteLoss();
  source?.close();
  source = null;
  listenersByEvent.clear();
  scheduleRecovery();
}

function noteLoss(): void {
  isCaughtUp = false;
  losses += 1;
}

function noteSignOfLife(): void {
  signDueAt = Date.now() + SILENCE_LIMIT_MS;
  if (isCaughtUp) noteCaughtUp();
}

function noteCaughtUp(): void {
  isCaughtUp = true;
  connectedUntil = Date.now();
  noticeDueAt = connectedUntil + NOTICE_AFTER_MS;
  useConnectionStore.setState({ lostSince: null });
}

function watch(): void {
  const now = Date.now();
  // The device slept; a connection that is back right away needs no notice.
  if (now - watchedAt > ASLEEP_AFTER_MS) {
    noticeDueAt = Math.max(noticeDueAt, now + WOKEN_GRACE_MS);
  }
  watchedAt = now;
  if (source && now >= signDueAt) dropSource();
  if (now >= noticeDueAt) useConnectionStore.setState({ lostSince: connectedUntil });
}

async function refetchOnceChecked(): Promise<void> {
  const lossesBefore = losses;
  checkingReopened = true;
  const check = await useAuthStore.getState().checkSession();
  // Lost again meanwhile, or the app shows someone else and subscribes anew.
  if (losses !== lossesBefore || check === 'changed') return;
  if (check === 'no-answer') {
    dropSource();
    return;
  }
  checkingReopened = false;
  const unansweredBefore = unansweredRequests();
  await Promise.allSettled([...handlersByEvent.values()].flatMap(runHandlers));
  if (losses !== lossesBefore) return;
  // Without an answer the stores keep their old data and report nothing.
  if (unansweredRequests() !== unansweredBefore) {
    dropSource();
    return;
  }
  recoveryDelayMs = RECOVERY_DELAY_MIN_MS;
  noteCaughtUp();
}

function runHandlers(set: Set<SseHandler>): (void | Promise<unknown>)[] {
  return [...set].map((h) => {
    try {
      return h();
    } catch {
      /* a faulty handler must not poison the fan-out */
    }
  });
}

function scheduleRecovery(): void {
  if (recoveryTimer || handlersByEvent.size === 0) return;
  const delay = recoveryDelayMs;
  recoveryDelayMs = Math.min(delay * 2, RECOVERY_DELAY_MAX_MS);
  recoveryTimer = setTimeout(() => {
    recoveryTimer = null;
    void recover();
  }, delay);
}

async function recover(): Promise<void> {
  const check = await useAuthStore.getState().checkSession();
  // Settled meanwhile: every handler left, or a subscribe reopened.
  if (handlersByEvent.size === 0 || source) return;
  if (check === 'confirmed') ensureSource();
  else if (check === 'no-answer') scheduleRecovery();
}

function cancelRecovery(): void {
  if (recoveryTimer) clearTimeout(recoveryTimer);
  recoveryTimer = null;
}

function attachDomListener(es: EventSource, eventName: string): void {
  if (listenersByEvent.has(eventName)) return;
  const listener = (): void => {
    const set = handlersByEvent.get(eventName);
    if (set && !checkingReopened) runHandlers(set);
  };
  es.addEventListener(eventName, listener);
  listenersByEvent.set(eventName, listener);
}

function teardownIfIdle(): void {
  if (handlersByEvent.size > 0) return;
  cancelRecovery();
  if (watchTimer) clearInterval(watchTimer);
  watchTimer = null;
  recoveryDelayMs = RECOVERY_DELAY_MIN_MS;
  if (!source) return;
  for (const [name, listener] of listenersByEvent) {
    source.removeEventListener(name, listener);
  }
  listenersByEvent.clear();
  source.close();
  source = null;
}

/**
 * Subscribe to a typed SSE event. The handler is called once per frame
 * the server emits with this event name. Returns an unsubscribe handle;
 * dropping the last handler closes the underlying connection.
 */
export function onSseEvent(name: string, handler: SseHandler): () => void {
  if (!watchTimer) {
    // A view loads its data when it subscribes.
    noteCaughtUp();
    watchedAt = Date.now();
    watchTimer = setInterval(watch, WATCH_INTERVAL_MS);
  }
  let set = handlersByEvent.get(name);
  if (!set) {
    set = new Set();
    handlersByEvent.set(name, set);
  }
  set.add(handler);

  const es = ensureSource();
  attachDomListener(es, name);

  return () => {
    const current = handlersByEvent.get(name);
    if (!current) return;
    current.delete(handler);
    if (current.size === 0) {
      handlersByEvent.delete(name);
      const listener = listenersByEvent.get(name);
      if (listener && source) {
        source.removeEventListener(name, listener);
      }
      listenersByEvent.delete(name);
    }
    teardownIfIdle();
  };
}
