/**
 * Shows the page of a push the user opened while the app is open (AC-652).
 * It goes there through the router, not by a page load: `LeaveGuard` keeps
 * unsaved input, and uploads run on.
 */

import { useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { pageToOpen } from '@/sw/openPageMessage';

export function OpenedPush() {
  const navigate = useNavigate();
  const { pathname } = useLocation();

  useEffect(() => {
    // Absent in jsdom and on an insecure origin.
    const container = navigator.serviceWorker as ServiceWorkerContainer | undefined;
    const onMessage = (event: MessageEvent) => {
      const url = pageToOpen(event.data);
      // Already there: going again would drop the query, and with it an open
      // invoice draft. `LeaveGuard` does not ask when only the query changes.
      if (url && url !== pathname) void navigate(url);
    };
    container?.addEventListener('message', onMessage);
    return () => container?.removeEventListener('message', onMessage);
  }, [navigate, pathname]);

  return null;
}
