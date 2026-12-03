/**
 * Behaviour tests for useBackupStatusRefresh — the piece that keeps
 * the owner badge fresh between full reloads.
 *
 * Covers:
 *   - non-owner: no polling, no visibility handler (zero calls)
 *   - owner: the badge's status follows /me at least once a minute while visible
 *   - owner: hidden tab suppresses the call, visible resumes it
 *   - owner: visibilitychange -> visible triggers an immediate refresh
 *   - cleanup on unmount clears the interval + listener
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import type { BackupStatus } from '@/domain/backupBadge';

vi.mock('@/api/client', () => ({
  authApi: { me: vi.fn().mockResolvedValue({ ok: false }) },
}));

const { useBackupStatusRefresh } = await import('@/hooks/useBackupStatusRefresh');
const { useAuthStore } = await import('@/state/authStore');
const { authApi } = await import('@/api/client');
const realCheckSession = useAuthStore.getState().checkSession;

function setAuthUser(roles: string[] | null) {
  useAuthStore.setState({
    authUser: roles
      ? {
          id: 'u-1',
          username: 'u',
          displayName: 'u',
          roles,
          email: null,
          themePreference: 'system',
          pushMuted: false,
        }
      : null,
  });
}

function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
}

describe('useBackupStatusRefresh', () => {
  let checkSession: ReturnType<typeof vi.fn<() => Promise<void>>>;

  beforeEach(() => {
    vi.useFakeTimers();
    setHidden(false);
    // Replace checkSession with a spy so we can assert call counts without
    // touching the real /me path (mocked above to reject anyway).
    checkSession = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    useAuthStore.setState({ checkSession });
  });

  afterEach(() => {
    vi.useRealTimers();
    setAuthUser(null);
  });

  it('does nothing when the user is not authenticated', () => {
    setAuthUser(null);
    renderHook(() => useBackupStatusRefresh());
    vi.advanceTimersByTime(180_000);
    expect(checkSession).not.toHaveBeenCalled();
  });

  it('does nothing for a non-owner user', () => {
    setAuthUser(['office']);
    renderHook(() => useBackupStatusRefresh());
    vi.advanceTimersByTime(180_000);
    expect(checkSession).not.toHaveBeenCalled();
  });

  it("AC-615: an owner's visible view takes the status record from /me at least once a minute", async () => {
    setAuthUser(['owner']);
    const owner = useAuthStore.getState().authUser!;
    const recorded = (lastBackupAt: string): BackupStatus => ({
      lastBackupAt,
      lastBackupOk: true,
      lastDrillOk: null,
      updatedAt: lastBackupAt,
    });
    useAuthStore.setState({
      checkSession: realCheckSession,
      backupStatus: recorded('2026-06-01T09:00:00Z'),
    });
    const me = vi.mocked(authApi.me);
    renderHook(() => useBackupStatusRefresh());

    for (const lastBackupAt of ['2026-06-01T12:00:00Z', '2026-06-01T15:00:00Z']) {
      me.mockResolvedValue({
        ok: true,
        data: { user: owner, backupStatus: recorded(lastBackupAt) },
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(useAuthStore.getState().backupStatus).toEqual(recorded(lastBackupAt));
    }
  });

  it('suppresses polling while the tab is hidden', () => {
    setAuthUser(['owner']);
    renderHook(() => useBackupStatusRefresh());
    setHidden(true);
    vi.advanceTimersByTime(180_000);
    expect(checkSession).not.toHaveBeenCalled();
    setHidden(false);
    vi.advanceTimersByTime(60_000);
    expect(checkSession).toHaveBeenCalledTimes(1);
  });

  it('refreshes once on visibilitychange when the tab becomes visible', () => {
    setAuthUser(['owner']);
    renderHook(() => useBackupStatusRefresh());
    setHidden(true);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(checkSession).not.toHaveBeenCalled();
    setHidden(false);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(checkSession).toHaveBeenCalledTimes(1);
  });

  it('clears the interval and listener on unmount', () => {
    setAuthUser(['owner']);
    const { unmount } = renderHook(() => useBackupStatusRefresh());
    unmount();
    vi.advanceTimersByTime(180_000);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(checkSession).not.toHaveBeenCalled();
  });
});
