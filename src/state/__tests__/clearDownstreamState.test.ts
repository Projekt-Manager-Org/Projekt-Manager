/**
 * Signing out — by `Abmelden` or by an expired session — leaves nothing of
 * the previous user in memory for the next one on the same tab (#1397).
 *
 * The stores are discovered, not listed: a new one is covered, or fails
 * here until sign-out clears it.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { StoreApi } from 'zustand';

const { initUpload } = vi.hoisted(() => ({ initUpload: vi.fn() }));

vi.mock('@/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/client')>()),
  authApi: { logout: vi.fn().mockResolvedValue({ ok: true, data: { success: true } }) },
  attachmentApi: { initUpload },
}));

const { useAuthStore } = await import('@/state/authStore');
const { useAttachmentStore } = await import('@/state/attachmentStore');
const { useConfirmStore } = await import('@/state/confirmStore');

type AnyStore = StoreApi<Record<string, unknown>>;

/** The session itself, and a store that holds a callback — it has its own test below. */
const EXEMPT = ['useAuthStore', 'useConfirmStore'];

const modules = import.meta.glob<Record<string, unknown>>('../*Store.ts', { eager: true });
const stores = Object.values(modules)
  .flatMap((module) => Object.entries(module))
  .filter(([name, value]) => /^use\w+Store$/.test(name) && 'getInitialState' in Object(value))
  .filter(([name]) => !EXEMPT.includes(name)) as [string, AnyStore][];

function dataOf(state: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(state).filter(([, v]) => typeof v !== 'function'));
}

const SIGN_OUTS: [string, () => void | Promise<void>][] = [
  ['Abmelden', () => useAuthStore.getState().logout()],
  ['an expired session', () => useAuthStore.getState().handleSessionExpired()],
];

describe.each(SIGN_OUTS)('%s', (_name, signOut) => {
  beforeEach(() => {
    expect(stores).not.toHaveLength(0);
    initUpload.mockReset().mockImplementation(
      (_projectId, _input, signal: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason));
        }),
    );
    for (const [, store] of stores) store.setState(store.getInitialState(), true);
  });

  it.each(stores)('clears %s', async (_store, store) => {
    const initial = dataOf(store.getInitialState());
    store.setState(Object.fromEntries(Object.keys(initial).map((key) => [key, { left: 'over' }])));

    await signOut();

    expect(dataOf(store.getState())).toEqual(initial);
  });

  it('stops the running uploads and starts none that waits for its turn (#1552)', async () => {
    const uploads = ['a.pdf', 'b.pdf', 'c.pdf'].map((name) =>
      useAttachmentStore
        .getState()
        .uploadFile('p-1', new File(['x'], name, { type: 'application/pdf' }), {
          label: 'sonstiges',
          hasThumbnail: false,
        }),
    );
    await vi.waitFor(() => expect(initUpload).toHaveBeenCalledTimes(2));
    const signals = initUpload.mock.calls.map(([, , signal]) => signal as AbortSignal);

    await signOut();
    await Promise.all(uploads);

    expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
    expect(initUpload).toHaveBeenCalledTimes(2);
  });

  it('closes an open confirmation unconfirmed', async () => {
    const answer = useConfirmStore.getState().request('Datei löschen?');

    await signOut();

    expect(useConfirmStore.getState().isOpen).toBe(false);
    expect(await answer).toBe(false);
  });
});
