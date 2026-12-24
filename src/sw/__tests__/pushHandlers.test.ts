/** Service Worker push handler: the notification shows what the server sent (AC-648). */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { handlePush } from '../pushHandlers';

const showNotification = vi.fn();

/**
 * `pushHandlers` reads the worker global `self`. Under jsdom that is
 * `window`, which carries no `registration` — so the property is
 * installed for the duration of each test and removed afterwards.
 */
beforeEach(() => {
  showNotification.mockReset();
  Object.defineProperty(globalThis.self, 'registration', {
    value: { showNotification },
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  Reflect.deleteProperty(globalThis.self as unknown as Record<string, unknown>, 'registration');
});

/** Minimal stand-in for the parts of `PushEvent` the handler touches. */
function pushEvent(data: PushMessageData): PushEvent {
  return {
    data,
    waitUntil: (value: Promise<unknown>) => void value,
  } as unknown as PushEvent;
}

describe('AC-648: a push shows its title', () => {
  it('titles the notification with the payload title', () => {
    const data = {
      json: () => ({ title: 'Projekt 2026-014', body: 'Termin verschoben', url: '/projekte' }),
      text: () => '',
    } as unknown as PushMessageData;

    handlePush(pushEvent(data));
    expect(showNotification).toHaveBeenCalledWith(
      'Projekt 2026-014',
      expect.objectContaining({ body: 'Termin verschoben' }),
    );
  });
});
