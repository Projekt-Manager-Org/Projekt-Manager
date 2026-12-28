import { useCallback, useEffect, useRef, useState } from 'react';
import { useProjectManagementStore } from '@/state/projectManagementStore';
import { useProjectNumberPreflight } from './useProjectNumberPreflight';

/**
 * The number field of a form that creates a project: filled in with the next
 * project number once `shown` (AC-894), with its free / taken verdict (AC-815).
 */
export function useProjectNumber(shown: boolean) {
  const fetchNextNumber = useProjectManagementStore((s) => s.fetchNextNumber);
  const { status, check, reset } = useProjectNumberPreflight();
  const [number, setNumber] = useState('');
  const [suggested, setSuggested] = useState('');
  // Not derived from the values: text typed and cleared again counts too.
  const typedRef = useRef(false);

  const suggest = useCallback(async () => {
    // Also when the number stays: "free" would contradict a refusal.
    reset();
    if (typedRef.current) return;
    const next = await fetchNextNumber();
    if (next === null || typedRef.current) return;
    setNumber(next);
    setSuggested(next);
  }, [fetchNextNumber, reset]);

  useEffect(() => {
    if (shown) void suggest();
  }, [shown, suggest]);

  const type = (value: string) => {
    typedRef.current = true;
    setNumber(value);
    // The verdict re-runs on the next blur.
    reset();
  };

  return {
    number,
    /** Whether the user changed it: a number filled in is no unsaved input (AC-877). */
    changed: number !== suggested,
    status,
    type,
    check: () => void check(number),
    /** After the number was refused as taken: the next one, unless the user typed it (AC-895). */
    replaceTaken: suggest,
  };
}
