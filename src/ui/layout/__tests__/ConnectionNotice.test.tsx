/**
 * AC-969: an app that has lost the server says so on every view, and since when,
 * until its data is current again.
 *
 * <App /> with the real stores, API client and SSE client; only the network is
 * stubbed.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, screen } from '@testing-library/react';
import { useAuthStore } from '@/state/authStore';
import { openAs, PROJECTS, stubServer } from '@/test/stubbedApp';

const HEARTBEAT_MS = 25_000;

class Stream extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static latest: Stream;
  static opened = 0;
  readyState = Stream.CONNECTING;
  constructor() {
    super();
    Stream.latest = this;
    Stream.opened += 1;
  }
  close(): void {
    this.readyState = Stream.CLOSED;
  }
}
const server = {
  connects: () =>
    act(() => {
      Stream.latest.readyState = Stream.OPEN;
      Stream.latest.dispatchEvent(new Event('open'));
    }),
  /** Reaches the page only over an open connection. */
  sends: (event: string) =>
    act(() => {
      if (Stream.latest.readyState === Stream.OPEN) Stream.latest.dispatchEvent(new Event(event));
    }),
  isAlive: () => server.sends('heartbeat'),
  /** The connection ends, and its reconnect is refused. */
  ends: () =>
    act(() => {
      Stream.latest.readyState = Stream.CLOSED;
      Stream.latest.dispatchEvent(new Event('error'));
    }),
};

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
/** The device sleeps: the clock goes on, no timer runs. */
const sleep = (ms: number) => vi.setSystemTime(Date.now() + ms);
const notice = () => screen.queryByTestId('connection-notice');

/** What a request meets: the server, silence, or the proxy answering for the server. */
let network: 'up' | 'silent' | 'restarting';
let sessionChecks: number;
/** Requests for the projects that the server has not answered yet. */
let waiting: { answer: () => void; fail: () => void }[];
const answerProjects = () => waiting.splice(0).forEach(({ answer }) => answer());
const failProjects = () => waiting.splice(0).forEach(({ fail }) => fail());

/** Until the page, which has lost its connection, opens a new one. */
async function pageConnects() {
  for (let s = 0; s < 30 && Stream.latest.readyState === Stream.CLOSED; s++) await pass(1_000);
  expect(Stream.latest.readyState).toBe(Stream.CONNECTING);
}

/** Opens the board at 14:31:00 in Berlin; the server's last sign of life comes at 14:32:15. */
async function openBoard() {
  let title = 'Dach Müller';
  const list = () => ({ data: [{ ...PROJECTS[0], title }], total: 1 });
  let isFirst = true;
  stubServer({
    answers: {
      '/api/projects': () => {
        if (isFirst) {
          isFirst = false;
          return list();
        }
        return new Promise((resolve, reject) =>
          waiting.push({
            answer: () => resolve(list()),
            fail: () => reject(new TypeError('Failed to fetch')),
          }),
        );
      },
    },
  });
  const online = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string, init?: RequestInit) => {
    if (input === '/api/auth/me') sessionChecks += 1;
    if (network === 'up') return online(input, init);
    if (network === 'restarting') return Promise.resolve(new Response('', { status: 502 }));
    return new Promise((_, reject) =>
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
    );
  });
  const router = openAs('office', '/kanban');
  await pass(0);
  expect(document.body).toHaveTextContent(title);
  server.connects();
  for (let i = 0; i < 3; i++) {
    await pass(HEARTBEAT_MS);
    server.isAlive();
  }
  return { router, renameProject: (to: string) => (title = to) };
}

beforeEach(() => {
  network = 'up';
  sessionChecks = 0;
  waiting = [];
  vi.stubGlobal('EventSource', Stream);
  vi.useFakeTimers({ now: new Date('2026-04-10T12:31:00Z') });
  // Its own time limit does not follow the fake clock.
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const limit = new AbortController();
    setTimeout(() => limit.abort(), ms);
    return limit.signal;
  });
});

afterEach(() => {
  act(() => useAuthStore.getState().handleSessionExpired());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('AC-969: an app that has lost the server', () => {
  it('says so within a minute, on every view, until the data is current again', async () => {
    const { router, renameProject } = await openBoard();

    network = 'silent';
    renameProject('Dach Meier');
    await pass(60_000);

    expect(notice()).toHaveTextContent(
      'Keine Verbindung seit 14:32 Uhr. Neuere Änderungen fehlen. Die App verbindet sich von selbst wieder.',
    );
    await act(async () => void router.navigate('/projects'));
    await pass(10 * 60_000);
    expect(notice()).toHaveTextContent('seit 14:32 Uhr.');

    network = 'up';
    await pageConnects();
    server.connects();
    await pass(1_000);
    // Connected, but the old data is still on screen.
    server.isAlive();
    expect(notice()).toBeInTheDocument();

    answerProjects();
    await pass(100);
    expect(document.body).toHaveTextContent('Dach Meier');
    expect(notice()).not.toBeInTheDocument();
  });

  it('keeps saying so when the connection is lost again before the data is there', async () => {
    await openBoard();
    network = 'silent';
    await pass(10 * 60_000);
    network = 'up';
    await pageConnects();
    server.connects();
    await pass(0);
    expect(waiting).not.toHaveLength(0);

    server.ends();
    network = 'silent';
    // Sent over the connection that is gone: newer changes can be missing.
    answerProjects();
    await pass(20_000);

    expect(notice()).toHaveTextContent('seit 14:32 Uhr.');
  });

  it('keeps saying so while its requests get no answer, and tries again with pauses', async () => {
    const { renameProject } = await openBoard();
    network = 'silent';
    renameProject('Dach Meier');
    await pass(10 * 60_000);
    network = 'up';
    await pageConnects();

    const openedBefore = Stream.opened;
    for (let s = 0; s < 60; s++) {
      if (Stream.latest.readyState === Stream.CONNECTING) server.connects();
      await pass(0);
      failProjects();
      await pass(1_000);
      expect(notice()).toHaveTextContent('seit 14:32 Uhr.');
    }
    expect(Stream.opened - openedBefore).toBeGreaterThan(5);
    expect(Stream.opened - openedBefore).toBeLessThan(15);

    await pageConnects();
    server.connects();
    await pass(0);
    answerProjects();
    await pass(100);
    expect(document.body).toHaveTextContent('Dach Meier');
    expect(notice()).not.toBeInTheDocument();
  });

  it('keeps its new connection when a session check over an earlier one gets no answer', async () => {
    const { renameProject } = await openBoard();
    network = 'silent';
    await pass(60_000);
    network = 'up';
    await pageConnects();
    network = 'silent';
    server.connects(); // Its session check hangs for 10 s.
    await pass(0);
    server.ends();
    network = 'up';
    await pageConnects();
    server.connects();
    await pass(0);
    answerProjects();
    await pass(10_000);

    renameProject('Dach Meier');
    server.sends('project_changed');
    await pass(0);
    answerProjects();
    await pass(100);

    expect(document.body).toHaveTextContent('Dach Meier');
  });

  it('#1665: after a long time without a signal, connects again within 16 s of its return', async () => {
    await openBoard();
    network = 'silent';
    await pass(10 * 60_000);
    // Worst case: an attempt has just begun. It hangs for 10 s; then comes the longest pause.
    const checksBefore = sessionChecks;
    while (sessionChecks === checksBefore) await pass(100);
    network = 'up';

    await pass(16_000);

    expect(Stream.latest.readyState).toBe(Stream.CONNECTING);
  });

  it('names the day once it is another one', async () => {
    await openBoard();
    network = 'silent';
    await pass(60_000);

    await pass(10 * 60 * 60_000);

    expect(notice()).toHaveTextContent(
      'Keine Verbindung seit 10.04.2026, 14:32 Uhr. Neuere Änderungen fehlen. Die App verbindet sich von selbst wieder.',
    );
  });

  it('says nothing during a restart of the server, even long after its last sign of life', async () => {
    await openBoard();
    await pass(HEARTBEAT_MS - 1_000);

    server.ends();
    network = 'restarting';
    for (let s = 0; s < 35; s++) {
      if (s === 20) network = 'up';
      await pass(1_000);
      expect(notice()).not.toBeInTheDocument();
      if (s === 26) server.connects();
      answerProjects();
    }
    await pass(HEARTBEAT_MS);
    expect(notice()).not.toBeInTheDocument();
  });

  it('after the device slept, says so only if the connection does not come back', async () => {
    await openBoard();

    sleep(60 * 60_000);
    for (let s = 0; s < 3; s++) {
      await pass(1_000);
      expect(notice()).not.toBeInTheDocument();
    }
    server.connects();
    await pass(0);
    answerProjects();
    await pass(20_000);
    expect(notice()).not.toBeInTheDocument();

    sleep(60 * 60_000);
    network = 'silent';
    await pass(60_000);
    expect(notice()).toBeInTheDocument();
  });

  it('says nothing on the login screen', async () => {
    await openBoard();
    network = 'silent';
    await pass(60_000);
    expect(notice()).toBeInTheDocument();

    act(() => useAuthStore.getState().handleSessionExpired());

    expect(screen.getByTestId('login-form')).toBeInTheDocument();
    expect(notice()).not.toBeInTheDocument();
  });
});
