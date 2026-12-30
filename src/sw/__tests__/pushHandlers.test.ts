/** The service worker shows a push and opens it: from its entry file, with the worker's globals stubbed. */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useProjectStore } from '@/state/projectStore';
import { useUIStore } from '@/state/uiStore';
import { DRAFT, openAs, stubServer } from '@/test/stubbedApp';

type Listener = (event: Record<string, unknown>) => void;
const listeners = new Map<string, Listener>();
const showNotification = vi.fn();
const openWindow = vi.fn();
/** The windows and frames of the app, the one used last first. */
let openPages: ReturnType<typeof page>[];

const page = (path: string, frameType = 'top-level') => ({
  url: `${location.origin}${path}`,
  frameType,
  focus: vi.fn(),
  postMessage: vi.fn(),
});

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
  url: '/projects/faellig',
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
  async function open(): Promise<void> {
    const [, { data }] = showNotification.mock.lastCall!;
    await dispatch('notificationclick', { notification: { data, close: () => {} } });
  }

  /** The app as a client of the worker. */
  function openApp(path: string) {
    const container = new EventTarget();
    Object.defineProperty(navigator, 'serviceWorker', { value: container, configurable: true });
    stubServer();
    // A client keeps the address it was loaded at, wherever the app has gone since.
    const client = page(PUSH.url);
    client.postMessage.mockImplementation((data: unknown) =>
      container.dispatchEvent(new MessageEvent('message', { data })),
    );
    openPages = [client];
    return { client, router: openAs('office', path) };
  }

  afterEach(() => {
    useProjectStore.setState(useProjectStore.getInitialState(), true);
    useUIStore.setState({ selectedProjectId: null });
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, 'serviceWorker');
  });

  it('shows its page in the open app, and only once it is opened', async () => {
    const { client, router } = openApp('/kanban');
    await screen.findByTestId('kanban-board');
    // The side panel of the board would cover the page.
    act(() => useUIStore.getState().selectProject('geplant'));
    await screen.findByTestId('detail-panel');

    await act(receive);
    expect(router.state.location.pathname).toBe('/kanban');
    expect(client.focus).not.toHaveBeenCalled();

    await act(open);
    await waitFor(() => expect(router.state.location.pathname).toBe(PUSH.url));
    expect(screen.queryByTestId('detail-panel')).not.toBeInTheDocument();
    expect(client.focus).toHaveBeenCalledTimes(1);
    expect(openWindow).not.toHaveBeenCalled();
  });

  it('uses the window used last (ui/index.md §8.7.1), not a preview in it', async () => {
    const [preview, last, other] = [page('/x.pdf', 'nested'), page('/kanban'), page('/daten')];
    openPages = [preview, last, other];

    await receive();
    await open();

    expect(last.postMessage).toHaveBeenCalledTimes(1);
    expect(last.focus).toHaveBeenCalledTimes(1);
    for (const unused of [preview, other]) {
      expect(unused.postMessage).not.toHaveBeenCalled();
      expect(unused.focus).not.toHaveBeenCalled();
    }
  });

  it('AC-877: keeps the input of an invoice draft open on its page', async () => {
    const { client } = openApp(`${PUSH.url}?editDraft=${DRAFT.id}`);
    const [field] = within(await screen.findByRole('dialog')).getAllByRole('textbox');
    await userEvent.type(field!, 'neu');

    await act(receive);
    await act(open);

    expect(client.focus).toHaveBeenCalledTimes(1);
    expect(field).toBeInTheDocument();
  });

  it('opens a window if the app has none', async () => {
    await receive();
    await open();

    expect(openWindow).toHaveBeenCalledExactlyOnceWith(PUSH.url);
  });
});
