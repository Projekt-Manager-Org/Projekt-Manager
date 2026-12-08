/**
 * The in-flight lock of a form: one change at a time. In a form dialog
 * (AC-757) `whenIdle` also keeps it open while the change runs, and
 * `<LockFieldset>` disables every control while `inFlight`.
 *
 * The lock lives in a ref as well as in state: a second `run` in the same
 * tick, before React re-renders, still sees it.
 */

import { useCallback, useRef, useState } from 'react';

export function useInFlight() {
  const lockedRef = useRef(false);
  const [inFlight, setInFlight] = useState(false);

  /** Runs `change` unless one is already in flight; resolves to `undefined` if refused. */
  const run = useCallback(async <T>(change: () => Promise<T>): Promise<T | undefined> => {
    if (lockedRef.current) return undefined;
    lockedRef.current = true;
    setInFlight(true);
    try {
      return await change();
    } finally {
      lockedRef.current = false;
      setInFlight(false);
    }
  }, []);

  /** Wraps a close or dismiss handler so it does nothing while a change is in flight. */
  const whenIdle = useCallback(
    (handler: () => void) => () => {
      if (!lockedRef.current) handler();
    },
    [],
  );

  return { inFlight, run, whenIdle };
}
