/**
 * `useInFlight` — one write at a time (ARCHITECTURE.md § Edit Concurrency):
 * a change started while another is in flight is refused, even before React
 * re-renders. That the dialogs lock while in flight is pinned per dialog
 * (AC-757).
 */

import { describe, it, expect, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useInFlight } from '@/hooks/useInFlight';
import { deferred } from '@/test/dialogInFlight';

describe('useInFlight', () => {
  it('refuses a second change while the first is in flight, then accepts the next', async () => {
    const { result } = renderHook(() => useInFlight());
    const first = deferred<string>();
    const second = vi.fn(async () => 'second');

    let firstRun!: Promise<string | undefined>;
    let refused!: Promise<string | undefined>;
    act(() => {
      // Same tick: `inFlight` state has not re-rendered yet.
      firstRun = result.current.run(() => first.promise);
      refused = result.current.run(second);
    });

    expect(await refused).toBeUndefined();
    expect(second).not.toHaveBeenCalled();
    await act(async () => first.resolve('first'));
    expect(await firstRun).toBe('first');

    await act(async () => {
      expect(await result.current.run(second)).toBe('second');
    });
  });
});
