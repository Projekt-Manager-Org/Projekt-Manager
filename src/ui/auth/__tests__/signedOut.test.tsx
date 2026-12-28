/**
 * The signed-out app — <App /> with the real stores, the real API client
 * and the real SSE client; only `fetch` and `EventSource` are stubbed.
 *
 *   - AC-573: while no one is signed in, every path shows the login
 *     screen and nothing else, whatever data is still in memory.
 *   - AC-395: a page load with a valid session shows the app.
 *   - AC-566: signing in lands on the view of the role.
 *   - AC-755: a refused sign-in says so, in German.
 *   - AC-25: `Abmelden` shows the login screen; that the session is gone is in
 *     `src/server/__tests__/auth.test.ts`.
 *   - AC-883: an `Abmelden` the server does not confirm keeps the app open
 *     and says so.
 *   - AC-26: after `Abmelden`, going back through the history shows no
 *     project data. The server half (the old session reads nothing) is in
 *     `src/server/__tests__/auth.test.ts`.
 *   - AC-27: a session ended elsewhere while the app sits idle shows the
 *     login screen with the expiry message within one heartbeat plus 30 s.
 *     The server ends the realtime connection within the heartbeat
 *     (AC-275, `attachments-events-route.test.ts`); this file pins the
 *     client's 30 s from there. An owner's session check can notice the
 *     end first; the outcome is the same.
 *   - AC-612: signing in shows the owner the backup badge, judged by
 *     today's date.
 *   - A session check without an answer about the session (no connection,
 *     5xx) leaves the user signed in (#1397).
 *
 * Reads other than the session probe never settle: no response but the
 * ones under test can end the session.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation, useNavigate } from 'react-router';
import type { AuthUser } from '@/api/client';
import type { Project } from '@/domain/types';
import type { BackupStatus } from '@/domain/backupBadge';
import { BACKUP_THRESHOLDS } from '@/config/backupThresholds';
import { BRANDING } from '@/config/brandingConfig';
import { ROUTES } from '@/config/routes';
import { STRINGS } from '@/config/strings';
import { App } from '@/App';
import { useAuthStore } from '@/state/authStore';
import { useProjectStore } from '@/state/projectStore';

const OWNER: AuthUser = {
  id: 'u-owner',
  username: 'inhaber',
  displayName: 'Thomas Berger',
  roles: ['owner'],
  email: null,
  themePreference: 'system',
  pushMuted: false,
};

const PROJECT = {
  id: 'p-1',
  version: 1,
  number: 'P-2026-017',
  title: 'Treppenhaus Lindenstraße',
  status: 'geplant',
  statusChangedAt: '2026-04-01T00:00:00Z',
  plannedStart: '2026-05-04',
  plannedEnd: '2026-05-08',
  createdAt: '2026-04-01T00:00:00Z',
  updatedAt: '2026-04-01T00:00:00Z',
  customerId: 'c-1',
  customer: null,
  siteAddress: null,
  assignedWorkers: [],
  estimatedValue: null,
  notes: null,
  deleted: false,
  createdBy: null,
  updatedBy: null,
} as Project;

const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString();

/** Amber by age alone: green for any clock but today's. */
const AGING_STATUS: BackupStatus = {
  lastBackupAt: daysAgo(BACKUP_THRESHOLDS.backupAmberDays + 1),
  lastBackupOk: true,
  lastDrillAt: daysAgo(0),
  lastDrillOk: true,
  updatedAt: daysAgo(0),
};

/** Set when the server's session ends — logout here, or elsewhere. */
let sessionEnded: boolean;
/** Latency of the session probe (`GET /api/auth/me`). */
let probeLatencyMs: number;
/** The user the server knows by those credentials. */
let account: AuthUser;
/** Whether the server refuses the credentials. */
let signInRefused: boolean;
/** Replaces the server's answer to `Abmelden`. */
let signOutFailure: ((init?: RequestInit) => Promise<Response>) | null;
/** Replaces the server's answer to the session probe. */
let probeFailure: (() => Promise<Response>) | null;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const path = String(input);
  if (path === '/api/auth/logout') {
    if (signOutFailure) return signOutFailure(init);
    sessionEnded = true;
    return json(200, { success: true });
  }
  if (path === '/api/auth/login') {
    if (signInRefused) {
      return json(401, { code: 'INVALID_CREDENTIALS', message: 'Anmeldung fehlgeschlagen.' });
    }
    sessionEnded = false;
    return json(200, { user: account, backupStatus: AGING_STATUS });
  }
  if (path === '/api/auth/me') {
    if (probeFailure) return probeFailure();
    const res = sessionEnded
      ? json(401, { code: 'SESSION_EXPIRED', message: '' })
      : json(200, { user: OWNER });
    return new Promise((resolve) => setTimeout(() => resolve(res), probeLatencyMs));
  }
  return new Promise(() => {});
}

function signIn(): void {
  useAuthStore.setState({ authUser: OWNER, authError: null, sessionChecked: true });
}

function LocationProbe() {
  return <span data-testid="location-probe">{useLocation().pathname}</span>;
}

/** The browser's back button. */
function BackButton() {
  const navigate = useNavigate();
  return (
    <button type="button" data-testid="history-back" onClick={() => void navigate(-1)}>
      back
    </button>
  );
}

/** No project data anywhere on the page. */
function expectNoProjectData(): void {
  expect(document.body).not.toHaveTextContent(PROJECT.number);
  expect(document.body).not.toHaveTextContent(PROJECT.title);
}

beforeEach(() => {
  sessionEnded = false;
  probeLatencyMs = 0;
  account = OWNER;
  signInRefused = false;
  probeFailure = null;
  signOutFailure = null;
  vi.stubGlobal('fetch', vi.fn(fakeFetch));
  useAuthStore.setState({ authUser: null, authError: null, sessionChecked: true });
  useProjectStore.setState({ projects: [PROJECT], mutationInFlight: {}, mutationError: null });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('AC-573: while no one is signed in, only the login screen shows', () => {
  const paths = ['/', '/does-not-exist', ...ROUTES.map((r) => r.path.replace(':id', 'p-1'))];

  beforeEach(() => {
    // A fresh load with no session: the mount-time session check is refused.
    sessionEnded = true;
    useAuthStore.setState({ sessionChecked: false });
  });

  it.each(paths)('%s', async (path) => {
    // Project data left in memory must not leak onto the screen.
    const { container } = render(
      <MemoryRouter initialEntries={[path]}>
        <App />
      </MemoryRouter>,
    );

    // ui/index.md §8.1.1: the app name, `Benutzername`, `Passwort`, `Anmelden`.
    // Awaited, so the session check settles inside this test.
    const form = await screen.findByTestId('login-form');
    expect(useAuthStore.getState().sessionChecked).toBe(true);
    expect(screen.getByRole('heading', { name: BRANDING.appName })).toBeInTheDocument();
    expect(screen.getByLabelText('Benutzername')).toBeInTheDocument();
    expect(screen.getByLabelText('Passwort')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Anmelden' })).toBeInTheDocument();

    // Nothing beside the login screen: one root, holding the form.
    expect(container.childElementCount).toBe(1);
    expect(container.firstElementChild).toContainElement(form);
    expect(container.querySelector('header, nav, main')).toBeNull();
    expectNoProjectData();
  });

  it('nor anything of the app before the session check answers', async () => {
    probeLatencyMs = 50;
    const { container } = render(
      <MemoryRouter initialEntries={['/kanban']}>
        <App />
      </MemoryRouter>,
    );

    expect(container.querySelector('header, nav, main')).toBeNull();
    expect(screen.queryByTestId('kanban-board')).toBeNull();
    expectNoProjectData();
    await screen.findByTestId('login-form');
  });

  it('a first load without a session shows no expiry message', async () => {
    render(
      <MemoryRouter initialEntries={['/']}>
        <App />
      </MemoryRouter>,
    );

    // No session expired in an open app (AC-27): there was none.
    await screen.findByTestId('login-form');
    expect(screen.queryByTestId('login-error')).toBeNull();
  });
});

it('AC-395: a page load with a valid session keeps the user signed in', async () => {
  useAuthStore.setState({ sessionChecked: false });
  render(
    <MemoryRouter initialEntries={['/calendar']}>
      <App />
      <LocationProbe />
    </MemoryRouter>,
  );

  expect(await screen.findByTestId('calendar-view')).toBeInTheDocument();
  expect(screen.getByTestId('location-probe')).toHaveTextContent('/calendar');
  expect(screen.queryByTestId('login-form')).toBeNull();
  expect(useAuthStore.getState().authUser).toEqual(OWNER);
});

/** Fills in the login screen and submits it. */
async function submitSignIn(): Promise<void> {
  sessionEnded = true;
  render(
    <MemoryRouter initialEntries={['/']}>
      <App />
      <LocationProbe />
    </MemoryRouter>,
  );
  await userEvent.type(screen.getByLabelText('Benutzername'), OWNER.username);
  await userEvent.type(screen.getByLabelText('Passwort'), 'any');
  await userEvent.click(screen.getByRole('button', { name: 'Anmelden' }));
}

// ui/index.md §8.7.1: the first matching rule wins.
it.each([
  [['owner'], '/kanban', 'kanban-board'],
  [['office'], '/kanban', 'kanban-board'],
  [['worker'], '/meine-projekte', 'my-projects-view'],
  [['bookkeeper'], '/rechnungen', 'invoice-list-view'],
  [['bookkeeper', 'owner'], '/kanban', 'kanban-board'],
  [['owner', 'worker'], '/meine-projekte', 'my-projects-view'],
])('AC-566: after signing in, %j lands on %s', async (roles, path, view) => {
  account = { ...OWNER, roles };
  await submitSignIn();

  expect(await screen.findByTestId(view)).toBeInTheDocument();
  expect(screen.getByTestId('location-probe')).toHaveTextContent(path);
});

it('AC-755: a refused sign-in shows the error in German and stays on the login screen', async () => {
  signInRefused = true;
  await submitSignIn();

  expect(await screen.findByTestId('login-error')).toHaveTextContent('Anmeldung fehlgeschlagen.');
  expect(screen.getByTestId('login-form')).toBeInTheDocument();
  expectNoProjectData();
});

it('AC-25: Abmelden signs the user out and shows the login screen', async () => {
  signIn();
  render(
    <MemoryRouter initialEntries={['/kanban']}>
      <App />
    </MemoryRouter>,
  );

  await userEvent.click(screen.getByTestId('user-menu-trigger'));
  await userEvent.click(screen.getByRole('button', { name: 'Abmelden' }));

  expect(await screen.findByTestId('login-form')).toBeInTheDocument();
  expect(sessionEnded).toBe(true);
});

describe('AC-883: Abmelden that the server does not confirm', () => {
  const TIME_LIMIT_MS = 10_000;
  const MESSAGE = 'Abmelden fehlgeschlagen – Sie sind noch angemeldet. Bitte erneut versuchen.';

  async function clickSignOut(): Promise<void> {
    signIn();
    render(
      <MemoryRouter initialEntries={['/kanban']}>
        <App />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByTestId('user-menu-trigger'));
    fireEvent.click(screen.getByRole('button', { name: 'Abmelden' }));
    await act(() => vi.advanceTimersByTimeAsync(0));
  }

  /** Hangs until the client gives up. */
  const noAnswer = (init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason as Error));
    });

  function expectStillSignedIn(): void {
    expect(screen.getByRole('alert')).toHaveTextContent(MESSAGE);
    expect(screen.queryByTestId('login-form')).toBeNull();
    expect(screen.getByText(PROJECT.title)).toBeInTheDocument();
  }

  beforeEach(() => {
    vi.useFakeTimers();
    // The real one runs on a clock the fake timers do not reach.
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('', 'TimeoutError')), ms);
      return controller.signal;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([
    ['without a connection', () => Promise.reject(new TypeError('Failed to fetch'))],
    [
      'on a server error',
      () => Promise.resolve(json(500, { code: 'INTERNAL_ERROR', message: 'Ein interner Fehler' })),
    ],
  ])('%s, keeps the app open and says so', async (_when, failure) => {
    signOutFailure = failure;
    await clickSignOut();

    await vi.waitFor(expectStillSignedIn);
  });

  it('gives up after 10 seconds without an answer', async () => {
    signOutFailure = noAnswer;
    await clickSignOut();
    await act(() => vi.advanceTimersByTimeAsync(TIME_LIMIT_MS - 1));
    expect(screen.queryByRole('alert')).toBeNull();

    await act(() => vi.advanceTimersByTimeAsync(1));
    expectStillSignedIn();
  });

  it('takes the message away while the user tries again (#1534)', async () => {
    signOutFailure = () => Promise.reject(new TypeError('Failed to fetch'));
    await clickSignOut();
    await vi.waitFor(expectStillSignedIn);

    signOutFailure = noAnswer;
    fireEvent.click(screen.getByTestId('user-menu-trigger'));
    fireEvent.click(screen.getByRole('button', { name: 'Abmelden' }));
    await act(() => vi.advanceTimersByTimeAsync(0));

    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('leaves no message for the next user if the session ends meanwhile (#1534)', async () => {
    signOutFailure = noAnswer;
    await clickSignOut();
    sessionEnded = true;
    act(() => useAuthStore.getState().handleSessionExpired());
    await act(() => vi.advanceTimersByTimeAsync(TIME_LIMIT_MS));

    act(signIn);
    expect(screen.getByTestId('header')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows the login screen if the session has already ended', async () => {
    sessionEnded = true;
    signOutFailure = () => Promise.resolve(json(401, { code: 'SESSION_EXPIRED', message: '' }));
    await clickSignOut();

    await vi.waitFor(() => expect(screen.getByTestId('login-form')).toBeInTheDocument());
  });
});

it('AC-612: signing in shows an owner the state of the backup', async () => {
  await submitSignIn();

  expect(await screen.findByTestId('backup-badge')).toHaveAccessibleName(/^Backup: wird alt/);
});

describe('AC-26: after signing out, the back button shows no project data', () => {
  it('every earlier history entry shows the login screen', async () => {
    signIn();
    render(
      <MemoryRouter initialEntries={['/kanban']}>
        <App />
        <LocationProbe />
        <BackButton />
      </MemoryRouter>,
    );
    // Signed in, the entries to go back to show the project.
    expect(screen.getByText(PROJECT.title)).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('view-toggle-kalender'));
    expect(screen.getByTestId('location-probe')).toHaveTextContent('/calendar');
    await userEvent.click(screen.getByTestId('view-toggle-kanban'));
    expect(screen.getByText(PROJECT.title)).toBeInTheDocument();

    await userEvent.click(screen.getByTestId('user-menu-trigger'));
    await userEvent.click(screen.getByTestId('logout-button'));
    expect(await screen.findByTestId('login-form')).toBeInTheDocument();
    expectNoProjectData();

    for (const path of ['/calendar', '/kanban']) {
      await userEvent.click(screen.getByTestId('history-back'));
      expect(screen.getByTestId('location-probe')).toHaveTextContent(path);
      expect(screen.getByTestId('login-form')).toBeInTheDocument();
      expectNoProjectData();
    }
  });
});

describe('AC-27: a session ended elsewhere shows the login screen with the expiry message', () => {
  // WHATWG leaves the browser's reconnect delay implementation-defined,
  // "in the region of a few seconds".
  const BROWSER_RECONNECT_MS = 5_000;
  /** AC-27's bound, counted from the server closing the stream. */
  const CLIENT_BUDGET_MS = 30_000;

  class FakeEventSource {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    readyState = FakeEventSource.CONNECTING;
    private readonly listeners = new Map<string, Set<EventListener>>();

    constructor() {
      // eslint-disable-next-line @typescript-eslint/no-this-alias -- the test drives the source the client opened.
      source = this;
    }
    addEventListener(name: string, handler: EventListener): void {
      if (!this.listeners.has(name)) this.listeners.set(name, new Set());
      this.listeners.get(name)!.add(handler);
    }
    removeEventListener(name: string, handler: EventListener): void {
      this.listeners.get(name)?.delete(handler);
    }
    close(): void {
      this.readyState = FakeEventSource.CLOSED;
    }
    emit(name: string, readyState: number): void {
      this.readyState = readyState;
      for (const h of [...(this.listeners.get(name) ?? [])]) h({ type: name } as Event);
    }
  }
  let source: FakeEventSource | null;

  beforeEach(() => {
    source = null;
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('within 30 s of the server closing the realtime connection', async () => {
    signIn();
    // A slow mobile network.
    probeLatencyMs = 1_000;
    render(
      <MemoryRouter initialEntries={['/kanban']}>
        <App />
      </MemoryRouter>,
    );
    expect(screen.getByText(PROJECT.title)).toBeInTheDocument();
    act(() => source!.emit('open', FakeEventSource.OPEN));

    // Ended elsewhere; at its next heartbeat the server closes the stream.
    sessionEnded = true;
    act(() => source!.emit('error', FakeEventSource.CONNECTING));
    // The browser's reconnect is refused (401): the source closes for good.
    await act(() => vi.advanceTimersByTimeAsync(BROWSER_RECONNECT_MS));
    act(() => source!.emit('error', FakeEventSource.CLOSED));
    await act(() => vi.advanceTimersByTimeAsync(CLIENT_BUDGET_MS - BROWSER_RECONNECT_MS));

    expect(screen.getByTestId('login-form')).toBeInTheDocument();
    expect(screen.getByTestId('login-error')).toHaveTextContent(STRINGS.auth.sessionExpiredLogin);
    expectNoProjectData();
  });
});

describe("an owner's session check, on returning to the tab", () => {
  async function returnToTab(): Promise<void> {
    vi.mocked(fetch).mockClear();
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(probeLatencyMs);
    });
    expect(fetch).toHaveBeenCalledWith('/api/auth/me', expect.anything());
  }

  beforeEach(() => {
    vi.useFakeTimers();
    signIn();
    useAuthStore.setState({
      backupStatus: {
        lastBackupAt: new Date().toISOString(),
        lastBackupOk: true,
        lastDrillAt: new Date().toISOString(),
        lastDrillOk: true,
        updatedAt: new Date().toISOString(),
      },
    });
    render(
      <MemoryRouter initialEntries={['/kanban']}>
        <App />
      </MemoryRouter>,
    );
    expect(screen.getByText(PROJECT.title)).toBeInTheDocument();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('AC-27: an ended session shows the expiry message and clears the loaded data', async () => {
    sessionEnded = true;
    await returnToTab();

    expect(screen.getByTestId('login-error')).toHaveTextContent(STRINGS.auth.sessionExpiredLogin);
    expect(useProjectStore.getState().projects).toEqual([]);
  });

  it('without a connection, the user stays signed in (#1397)', async () => {
    probeFailure = () => Promise.reject(new TypeError('Failed to fetch'));
    await returnToTab();

    expect(screen.queryByTestId('login-form')).toBeNull();
    expect(screen.getByText(PROJECT.title)).toBeInTheDocument();
  });

  it('AC-612: a check the server fails to answer turns the backup badge to unknown', async () => {
    probeFailure = () => Promise.resolve(json(500, { code: 'INTERNAL_ERROR', message: '' }));
    await returnToTab();

    expect(screen.getByTestId('backup-badge')).toHaveAccessibleName(/status unbekannt/i);
  });
});
