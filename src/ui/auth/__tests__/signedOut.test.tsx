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
 *     client's 30 s from there. The session check that refreshes the backup
 *     badge can notice the end first; the outcome is the same.
 *   - AC-975: a page load without an answer about the session says so until
 *     there is one, then goes on. The page itself: `e2e/server-unreachable.spec.ts`.
 *   - AC-885: once the browser holds another user's session, the app shows
 *     that user and nothing of the previous one.
 *   - AC-612: signing in shows owner and office the backup badge, judged by
 *     today's date; the other roles get none.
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
import { useUIStore } from '@/state/uiStore';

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
  mirrorFailed: false,
};

/** Set when the server's session ends — logout here, or elsewhere. */
let sessionEnded: boolean;
/** Whose session the browser holds. */
let sessionUser: AuthUser;
/** Latency of the session probe (`GET /api/auth/me`). */
let probeLatencyMs: number;
/** The user the server knows by those credentials. */
let account: AuthUser;
/** Whether the server refuses the credentials. */
let signInRefused: boolean;
/** Replaces the server's answer to `Abmelden`. */
let signOutFailure: ((init?: RequestInit) => Promise<Response>) | null;
/** Replaces the server's answer to the session probe. */
let probeFailure: ((init?: RequestInit) => Promise<Response>) | null;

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
    if (probeFailure) return probeFailure(init);
    const res = sessionEnded
      ? json(401, { code: 'SESSION_EXPIRED', message: '' })
      : json(200, { user: sessionUser });
    return new Promise((resolve) => setTimeout(() => resolve(res), probeLatencyMs));
  }
  return new Promise(() => {});
}

/** Hangs until the client gives up. */
const noAnswer = (init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal!.reason as Error));
  });

/** Fake timers that also drive `AbortSignal.timeout`, whose own clock they do not reach. */
function fakeTimeLimits(): void {
  vi.useFakeTimers();
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('', 'TimeoutError')), ms);
    return controller.signal;
  });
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
  sessionUser = OWNER;
  probeLatencyMs = 0;
  account = OWNER;
  signInRefused = false;
  probeFailure = null;
  signOutFailure = null;
  vi.stubGlobal('fetch', vi.fn(fakeFetch));
  useAuthStore.setState({
    authUser: null,
    authError: null,
    sessionChecked: true,
    serverUnreachable: false,
  });
  useProjectStore.setState({
    projects: [PROJECT],
    loading: false,
    mutationInFlight: {},
    mutationError: null,
  });
  useUIStore.getState().selectProject(null);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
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

describe('AC-975: a page load without an answer about the session', () => {
  const MESSAGE = 'Der Server ist gerade nicht erreichbar.';

  function load(): void {
    fakeTimeLimits();
    useAuthStore.setState({ sessionChecked: false });
    render(
      <MemoryRouter initialEntries={['/calendar']}>
        <App />
      </MemoryRouter>,
    );
  }

  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  function expectNotReachable(): void {
    expect(screen.getByRole('alert')).toHaveTextContent(MESSAGE);
    expect(screen.queryByTestId('login-form')).toBeNull();
    expectNoProjectData();
  }

  it.each([
    ['no connection', () => Promise.reject(new TypeError('Failed to fetch'))],
    [
      'a server error',
      () => Promise.resolve(json(500, { code: 'SERVER_ERROR', message: 'Ein interner Fehler' })),
    ],
    ['an answer without a user', () => Promise.resolve(json(200, {}))],
  ])('%s: says so, and opens the app once there is one', async (_when, failure) => {
    probeFailure = failure;
    load();
    await pass(0);
    expectNotReachable();

    await pass(60_000);
    expectNotReachable();

    probeFailure = null;
    await pass(10_000);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('calendar-view')).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledWith('/api/projects', expect.anything());
  });

  it('shows the login screen once the server says that there is no session', async () => {
    probeFailure = () => Promise.reject(new TypeError('Failed to fetch'));
    load();
    await pass(0);
    expectNotReachable();

    probeFailure = null;
    sessionEnded = true;
    await pass(10_000);
    expect(screen.getByTestId('login-form')).toBeInTheDocument();
    expect(screen.queryByTestId('login-error')).toBeNull();
  });

  it('a silent server: says so after 10 seconds, without a break while it asks again', async () => {
    probeFailure = noAnswer;
    load();
    await pass(10_000 - 1);
    expect(screen.queryByRole('alert')).toBeNull();

    await pass(1);
    for (let second = 0; second < 30; second += 1) {
      expectNotReachable();
      await pass(1_000);
    }
  });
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

  function expectStillSignedIn(): void {
    expect(screen.getByRole('alert')).toHaveTextContent(MESSAGE);
    expect(screen.queryByTestId('login-form')).toBeNull();
    expect(screen.getByText(PROJECT.title)).toBeInTheDocument();
  }

  beforeEach(fakeTimeLimits);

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

it.each(['owner', 'office'])(
  'AC-612: signing in shows the state of the backup (%s)',
  async (role) => {
    account = { ...OWNER, roles: [role] };
    await submitSignIn();

    expect(await screen.findByTestId('backup-badge')).toHaveAccessibleName(/^Backup: wird alt/);
  },
);

it.each(['worker', 'bookkeeper'])(
  'ARCHITECTURE.md § Permission Gating: without `backup:read`, no backup badge, not even an unknown one (%s)',
  async (role) => {
    account = { ...OWNER, roles: [role] };
    await submitSignIn();

    expect(await screen.findByTestId('header')).toBeInTheDocument();
    expect(screen.queryByTestId('backup-badge')).toBeNull();
  },
);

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

describe("AC-885: an open app once the browser holds another user's session", () => {
  const BOOKKEEPER: AuthUser = {
    ...OWNER,
    id: 'u-bookkeeper',
    username: 'buchhaltung',
    displayName: 'Petra Klein',
    roles: ['bookkeeper'],
  };
  const OFFICE: AuthUser = {
    ...OWNER,
    id: 'u-office',
    username: 'buero',
    displayName: 'Maria Schmidt',
    roles: ['office'],
  };
  const NEXT_PROJECT = { ...PROJECT, id: 'p-2', number: 'P-2026-018', title: 'Fassade Nord' };

  beforeEach(() => {
    source = null;
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.useFakeTimers();
    // What the server answers belongs to the session, whatever the tab shows.
    vi.mocked(fetch).mockImplementation(async (input, init) =>
      String(input) === '/api/projects' && sessionUser !== OWNER
        ? json(200, { data: [NEXT_PROJECT] })
        : fakeFetch(input, init),
    );
  });

  function open(path = '/kanban'): void {
    signIn();
    render(
      <MemoryRouter initialEntries={[path]}>
        <App />
      </MemoryRouter>,
    );
    act(() => source!.emit('open', FakeEventSource.OPEN));
    expect(document.body).toHaveTextContent(PROJECT.title);
  }

  /** Types into a project's notes, which are saved when left. */
  function typeNotes(): void {
    open('/projects/p-1');
    const notes = screen.getByRole('textbox', { name: 'Notizen' });
    fireEvent.change(notes, { target: { value: 'Schlüssel beim Nachbarn' } });
  }

  async function expectShown(user: AuthUser): Promise<void> {
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(screen.getByTestId('user-menu-trigger')).toHaveTextContent(user.displayName);
    expect(screen.queryByTestId('login-form')).toBeNull();
    expectNoProjectData();
  }

  it('shows the new user and their data when the browser reconnects', async () => {
    open();
    const before = source;
    sessionUser = OFFICE;

    act(() => source!.emit('error', FakeEventSource.CONNECTING));
    act(() => source!.emit('open', FakeEventSource.OPEN));

    await expectShown(OFFICE);
    expect(screen.getByText(NEXT_PROJECT.title)).toBeInTheDocument();
    // The app listens for changes again.
    expect(source).not.toBe(before);
    act(() => source!.emit('open', FakeEventSource.OPEN));
    vi.mocked(fetch).mockClear();
    act(() => source!.emit('project_changed', FakeEventSource.OPEN));
    expect(fetch).toHaveBeenCalledWith('/api/projects', expect.anything());
  });

  it('so it does after the connection closed for good', async () => {
    open();
    sessionUser = OFFICE;

    act(() => source!.emit('error', FakeEventSource.CLOSED));
    await act(() => vi.advanceTimersByTimeAsync(1_000));

    await expectShown(OFFICE);
  });

  it('so it does when an owner returns to the tab', async () => {
    open();
    sessionUser = OFFICE;

    act(() => void document.dispatchEvent(new Event('visibilitychange')));

    await expectShown(OFFICE);
  });

  describe.each([
    ['theme', () => useAuthStore.getState().updateThemePreference('dark')],
    ['mute', () => useAuthStore.getState().updatePushMuted(true)],
  ])('a %s change of the previous user', (_what, change) => {
    /** Sends the change; the server answers it when the test says so. */
    async function send(): Promise<(answer: Response) => Promise<void>> {
      open();
      let settle!: (answer: Response) => void;
      vi.mocked(fetch).mockImplementation((input, init) =>
        init?.method === 'PATCH' ? new Promise((r) => (settle = r)) : fakeFetch(input, init),
      );
      act(() => void change());
      return async (answer) => {
        settle(answer);
        await act(() => vi.advanceTimersByTimeAsync(100));
      };
    }

    it('that was applied to the new one shows the new one', async () => {
      const answer = await send();
      sessionUser = OFFICE;
      await answer(json(200, { user: OFFICE }));

      await expectShown(OFFICE);
    });

    it.each([
      ['refused', () => json(500, { code: 'SERVER_ERROR', message: 'x' })],
      ['applied', () => json(200, { user: OWNER })],
    ])('that is %s late does not bring them back (#1536)', async (_how, late) => {
      const answer = await send();
      sessionUser = OFFICE;
      act(() => void document.dispatchEvent(new Event('visibilitychange')));
      await expectShown(OFFICE);

      await answer(late());

      await expectShown(OFFICE);
      expect(screen.queryByTestId('mutation-error-banner')).toBeNull();
    });
  });

  it('drops what the previous user typed', async () => {
    typeNotes();
    sessionUser = OFFICE;

    act(() => source!.emit('error', FakeEventSource.CONNECTING));
    act(() => source!.emit('open', FakeEventSource.OPEN));

    await expectShown(OFFICE);
    expect(screen.queryByDisplayValue('Schlüssel beim Nachbarn')).toBeNull();
    const changes = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'PATCH');
    expect(changes).toEqual([]);
  });

  it('shows no view the new user has no access to', async () => {
    open();
    sessionUser = BOOKKEEPER;

    act(() => source!.emit('error', FakeEventSource.CONNECTING));
    act(() => source!.emit('open', FakeEventSource.OPEN));

    await expectShown(BOOKKEEPER);
    expect(screen.getByTestId('not-permitted-view')).toBeInTheDocument();
  });

  it('keeps the open view when the same user signed in again', async () => {
    typeNotes();
    const before = source;

    act(() => source!.emit('error', FakeEventSource.CONNECTING));
    act(() => source!.emit('open', FakeEventSource.OPEN));
    await act(() => vi.advanceTimersByTimeAsync(0));

    expect(screen.getByDisplayValue('Schlüssel beim Nachbarn')).toBeInTheDocument();
    expect(source).toBe(before);
  });

  it('#1536: a reconnect refetches for a user whose session is confirmed', async () => {
    // A worker's app has no subscription but the ones that follow the user.
    sessionUser = { ...OWNER, roles: ['worker'] };
    useAuthStore.setState({ authUser: sessionUser });
    render(
      <MemoryRouter initialEntries={['/kanban']}>
        <App />
      </MemoryRouter>,
    );
    act(() => source!.emit('open', FakeEventSource.OPEN));
    const before = source;
    vi.mocked(fetch).mockClear();

    act(() => source!.emit('error', FakeEventSource.CONNECTING));
    act(() => source!.emit('open', FakeEventSource.OPEN));
    await act(() => vi.advanceTimersByTimeAsync(100));

    expect(fetch).toHaveBeenCalledWith('/api/projects', expect.anything());
    expect(source).toBe(before);
  });

  it('a check still running when the user signs out changes nothing (#1536)', async () => {
    open();
    probeLatencyMs = 5_000;
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    await act(() => useAuthStore.getState().logout());
    await act(() => vi.advanceTimersByTimeAsync(probeLatencyMs));

    expect(screen.getByTestId('login-form')).toBeInTheDocument();
  });
});

describe('the session check that refreshes the backup badge, on returning to the tab', () => {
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
        mirrorFailed: false,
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
