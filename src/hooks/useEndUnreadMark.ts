/**
 * Ends the user's unread mark on the project they view (AC-929). `projectId` is
 * null until the page shows the project.
 *
 * Runs on every load of the marks, not only when this project's mark appears: an
 * event right after a view leaves it unread without a change in between. When the
 * marks could not be loaded, the project may be unread, so its mark ends too.
 */

import { useEffect } from 'react';
import { useUnreadStore } from '@/state/unreadStore';

export function useEndUnreadMark(projectId: string | null): void {
  const unread = useUnreadStore((s) => s.projectIds);
  const isUnknown = useUnreadStore((s) => s.loadError !== null);
  const end = useUnreadStore((s) => s.end);

  useEffect(() => {
    if (projectId === null || !(isUnknown || unread.has(projectId))) return;
    const endIfVisible = () => {
      if (document.visibilityState === 'visible') void end(projectId);
    };
    endIfVisible();
    document.addEventListener('visibilitychange', endIfVisible);
    return () => document.removeEventListener('visibilitychange', endIfVisible);
  }, [projectId, unread, isUnknown, end]);
}
