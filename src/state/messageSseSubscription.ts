/**
 * Refreshes the loaded message lists on every `message_changed` SSE frame
 * (ADR-0025, AC-833). The event names no project (AC-680), so every loaded one
 * is refetched. Called from the auth-gated `useEffect` in `App.tsx`, like
 * `attachmentSseSubscription.ts`.
 */

import { MESSAGE_CHANGED } from '@/config/sseEvents';
import { onSseEvent } from '@/sse/client';
import { useMessageStore } from './messageStore';

export function subscribeMessageStoreToSse(): () => void {
  return onSseEvent(MESSAGE_CHANGED, () => {
    const { byProject, loadErrorByProject, fetchForProject } = useMessageStore.getState();
    for (const projectId of Object.keys({ ...byProject, ...loadErrorByProject })) {
      void fetchForProject(projectId);
    }
  });
}
