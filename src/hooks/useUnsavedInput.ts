/**
 * Asks before a form's input is dropped (AC-877). `values` is everything the
 * user can change in the form; it is unsaved while it differs from `stored`.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { confirmDiscard, holdInput } from '@/state/unsavedInput';

interface Options {
  /** What is stored now; without it, what the form opened with. */
  stored?: unknown;
  saving?: boolean;
  /** For a dialog that a view change does not unmount: closes it. */
  onDiscard?: () => void;
}

export function useUnsavedInput(
  values: unknown,
  { stored, saving = false, onDiscard }: Options = {},
) {
  const current = JSON.stringify(values);
  const [opened] = useState(current);
  const unsaved = current !== (stored === undefined ? opened : JSON.stringify(stored));

  const onDiscardRef = useRef(onDiscard);
  useEffect(() => {
    onDiscardRef.current = onDiscard;
  });

  useEffect(() => {
    if (!unsaved) return;
    return holdInput({ saving, onDiscard: () => onDiscardRef.current?.() });
  }, [unsaved, saving]);

  /** Wraps a close handler: asks first while there is unsaved input. */
  const askFirst = useCallback(
    (close: () => void) => () => {
      if (!unsaved) {
        close();
        return;
      }
      void confirmDiscard().then((discard) => {
        if (discard) close();
      });
    },
    [unsaved],
  );

  return { askFirst };
}
