/**
 * A field that saves when the user leaves it: going back, switching the view
 * and signing out leave it too, and a reload asks (AC-878, AC-879).
 *
 * @param changed whether the field holds text that differs from the stored value
 * @param save saves the text; resolves to `false` if that failed
 */

import { useEffect, useRef, type RefObject } from 'react';
import { holdInput, isAskingToDiscard } from '@/state/unsavedInput';

export function useFieldSavedWhenLeft(
  ref: RefObject<HTMLElement | null>,
  changed: boolean,
  save: () => Promise<boolean> | undefined,
) {
  const lastSave = useRef<Promise<boolean>>(undefined);

  useEffect(() => {
    if (!changed) return;
    return holdInput({
      leave: () => {
        ref.current?.blur();
        return lastSave.current;
      },
    });
  }, [ref, changed]);

  return {
    onBlur: () => {
      if (!isAskingToDiscard()) lastSave.current = save();
    },
    isTyping: () => changed && document.activeElement === ref.current,
  };
}
