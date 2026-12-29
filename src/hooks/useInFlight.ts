/**
 * The in-flight lock of a form: one change at a time. In a form dialog
 * (AC-757) `whenIdle` also keeps it open while the change runs, and
 * `<LockFieldset>` disables every control while `inFlight`.
 *
 * The user can leave a form whose change has no answer (AC-877). When the
 * answer comes, the form must not act on what shows by then, and nobody sees a
 * message inside it. So `run` hands it nothing, and the banner shows a failure.
 *
 * The lock lives in a ref as well as in state: a second `run` in the same
 * tick, before React re-renders, still sees it.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuthStore } from '@/state/authStore';
import { useProjectStore } from '@/state/projectStore';

/** Takes the message of a failed change out of the store that holds it. */
export function takeError(store: {
  getState: () => { error: string | null; clearError: () => void };
}): string | null {
  const { error, clearError } = store.getState();
  clearError();
  return error;
}

export function useInFlight() {
  const lockedRef = useRef(false);
  const leftRef = useRef(false);
  const [inFlight, setInFlight] = useState(false);

  useEffect(() => {
    leftRef.current = false;
    return () => {
      leftRef.current = true;
    };
  }, []);

  /**
   * Runs `change` unless one is already in flight; resolves to `undefined` if
   * refused, or if the form was left meanwhile, which `change` can ask through
   * `hasLeft`. `messageOf` gives the message of a failure; without it, `change`
   * puts that in the banner itself or stores nothing.
   */
  const run = useCallback(
    async <T>(
      change: (hasLeft: () => boolean) => Promise<T>,
      messageOf?: (result: T) => string | null,
    ): Promise<T | undefined> => {
      if (lockedRef.current) return undefined;
      lockedRef.current = true;
      setInFlight(true);
      const userId = useAuthStore.getState().authUser?.id;
      try {
        const result = await change(() => leftRef.current);
        if (!leftRef.current) return result;
        // The next user must not see it.
        if (useAuthStore.getState().authUser?.id !== userId) return undefined;
        const message = messageOf?.(result);
        if (message) useProjectStore.getState().reportMutationError(message);
        return undefined;
      } finally {
        lockedRef.current = false;
        setInFlight(false);
      }
    },
    [],
  );

  /** Wraps a close or dismiss handler so it does nothing while a change is in flight. */
  const whenIdle = useCallback(
    (handler: () => void) => () => {
      if (!lockedRef.current) handler();
    },
    [],
  );

  return { inFlight, run, whenIdle };
}
