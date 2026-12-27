/**
 * Holds a navigation back while there is unsaved input and asks (AC-877).
 * The router allows one blocker, so this is mounted once, in `src/router.tsx`.
 */

import { useCallback, useEffect, useRef } from 'react';
import { useBlocker, type BlockerFunction } from 'react-router';
import { confirmLeave, hasUnsavedInput, leaveFields } from '@/state/unsavedInput';

export function LeaveGuard() {
  // A later navigation replaces the one the open question was asked for.
  const latest = useRef(0);

  const blocker = useBlocker(
    useCallback<BlockerFunction>(({ currentLocation, nextLocation }) => {
      // Only the query changes, e.g. by a list filter: the forms stay mounted.
      if (nextLocation.pathname === currentLocation.pathname) return false;
      latest.current += 1;
      void leaveFields();
      return hasUnsavedInput();
    }, []),
  );

  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    const asked = latest.current;
    void confirmLeave().then((leave) => {
      if (asked !== latest.current) return;
      if (leave) blocker.proceed();
      else blocker.reset();
    });
  }, [blocker]);

  return null;
}
