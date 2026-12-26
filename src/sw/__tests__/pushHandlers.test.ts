/** The service worker shows a push and opens it: from its entry file, with the worker's globals stubbed. */

import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';

type Listener = (event: Record<string, unknown>) => void;
const listeners = new Map<string, Listener>();
const showNotification = vi.fn();
const openWindow = vi.fn();
let openPages: { url: string; focus: () => void }[];

beforeAll(async () => {
  // `self` is jsdom's window here.
  vi.spyOn(self, 'addEventListener').mockImplementation((type: string, listener: unknown) => {
    listeners.set(type, listener as Listener);
  });
  Object.assign(self, {
    registration: { showNotification },
    clients: { matchAll: async () => openPages, openWindow },
  });
  await import('../index');
});

beforeEach(() => {
  vi.clearAllMocks();
  openPages = [];
});

/** Delivers `event` to the worker and waits for the work it keeps the worker alive for. */
async function dispatch(type: string, event: Record<string, unknown>): Promise<void> {
  let work: unknown;
  listeners.get(type)!({ ...event, waitUntil: (promise: unknown) => void (work = promise) });
  await work;
}

const PUSH = {
  title: 'Projekt archiviert',
  body: '2026-014 Dach',
  url: '/projects/p-1',
};
const receive = () => dispatch('push', { data: { json: () => PUSH } });

it('AC-645, AC-648, AC-649: a push is shown with its title and text', async () => {
  await receive();

  expect(showNotification).toHaveBeenCalledExactlyOnceWith(
    PUSH.title,
    expect.objectContaining({ body: PUSH.body }),
  );
});

describe('AC-652: opening a push', () => {
  const page = (path: string) => ({ url: `${location.origin}${path}`, focus: vi.fn() });

  async function open(): Promise<void> {
    await receive();
    const [, { data }] = showNotification.mock.lastCall!;
    await dispatch('notificationclick', { notification: { data, close: () => {} } });
  }

  it('opens its page while the app shows another', async () => {
    openPages = [page('/kanban')];

    await open();

    expect(openWindow).toHaveBeenCalledExactlyOnceWith('/projects/p-1');
    expect(openPages[0]!.focus).not.toHaveBeenCalled();
  });

  it('goes to its page if that is open', async () => {
    openPages = [page('/kanban'), page('/projects/p-1')];

    await open();

    expect(openPages[1]!.focus).toHaveBeenCalledTimes(1);
    expect(openWindow).not.toHaveBeenCalled();
  });
});
