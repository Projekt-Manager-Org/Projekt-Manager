/**
 * Asks before a form's input is dropped (AC-877). `values` is everything the
 * user can change in the form; it is unsaved while it differs from what the
 * form opened with.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { confirmDiscard, holdInput } from '@/state/unsavedInput';

interface Options {
  saving?: boolean;
  /** For a dialog that a view change does not unmount: closes it. */
  onDiscard?: () => void;
}

export function useUnsavedInput(values: unknown, { saving = false, onDiscard }: Options = {}) {
  const current = JSON.stringify(values);
  const [original, setOriginal] = useState<string | null>(current);
  if (original === null) setOriginal(current);
  const unsaved = original !== null && current !== original;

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

  /** The form shows newly loaded values: they are the original from now on. */
  const rebase = useCallback(() => setOriginal(null), []);

  return { askFirst, rebase };
}
