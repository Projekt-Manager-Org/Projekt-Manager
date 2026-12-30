/**
 * Loads the unread marks, and reloads them on every `unread_changed` SSE frame
 * (ADR-0025, AC-833). Called from the auth-gated `useEffect` in `App.tsx`, like
 * `projectSseSubscription.ts`.
 */

import { UNREAD_CHANGED } from '@/config/sseEvents';
import { onSseEvent } from '@/sse/client';
import { useUnreadStore } from './unreadStore';

export function subscribeUnreadStoreToSse(): () => void {
  const { fetch } = useUnreadStore.getState();
  void fetch();
  return onSseEvent(UNREAD_CHANGED, () => void fetch());
}
