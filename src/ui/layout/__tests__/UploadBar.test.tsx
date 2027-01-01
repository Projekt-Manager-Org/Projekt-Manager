/**
 * The upload bar on every view: the progress of the running uploads (AC-916),
 * their wait for a lost connection (AC-968) and the failed ones (AC-832). Which failures there are, and what a retry
 * sends: `src/ui/detail/__tests__/UploadCta.test.tsx`.
 *
 * <App /> with the real stores and API client; only the network is stubbed.
 */

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useAttachmentStore } from '@/state/attachmentStore';
import { useToastStore } from '@/state/toastStore';
import { openAs, reloadAsks, stubServer } from '@/test/stubbedApp';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** A version-2 header (ADR-0024 § Self-describing objects): u32 BE length, envelope. */
const ENVELOPE = 'age-encryption.org/v1\n-> stub\n';
const HEADER = btoa(`\0\0\0${String.fromCharCode(ENVELOPE.length)}${ENVELOPE}`);

interface Transfer {
  /** Reports this share of the body as sent. */
  send: (share: number) => void;
  arrive: () => void;
  breakOff: () => void;
  refuse: () => void;
}

/** Opens a project as owner; the test drives every transfer to storage, in order. */
async function openProject() {
  const transfers: Transfer[] = [];
  const changes = stubServer({
    write: (body) => {
      if ('fileName' in body)
        return json({ attachment: { id: `id-${body.fileName}` }, originalHeader: HEADER });
      if ('contentMd5' in body)
        return json({ originalUpload: { url: 'https://storage.test/object', headers: {} } });
      return json({});
    },
    put: (_url, body, reportSent) =>
      new Promise((resolve, reject) => {
        transfers.push({
          send: (share) => act(() => reportSent(body.size * share)),
          arrive: () => resolve(new Response(null)),
          breakOff: () => reject(new TypeError('connection lost')),
          refuse: () => resolve(new Response(null, { status: 503 })),
        });
      }),
  });
  const router = openAs('owner', '/projects/geplant');
  await screen.findByTestId('upload-drop-zone');
  /** The nth transfer, once it has started. */
  const transfer = async (n: number) => {
    await waitFor(() => expect(transfers.length).toBeGreaterThanOrEqual(n));
    return transfers[n - 1]!;
  };
  /** The uploads the server was asked to complete. */
  const completed = () =>
    changes.flatMap((change) => /attachments\/(.+)\/complete$/.exec(change)?.[1] ?? []).sort();
  return { router, transfer, transfers, completed };
}

/** From now on the app answers so, `online` being its usual answer; `tried` are the changes that did not get through. */
function loseApp(answer: (online: () => Promise<Response>) => Promise<Response>) {
  const online = globalThis.fetch;
  const tried: string[] = [];
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    if (init?.method && init.method !== 'GET') tried.push(url);
    return answer(() => online(url, init));
  });
  return { tried, comeBack: () => vi.stubGlobal('fetch', online) };
}
const noConnection = (): Promise<Response> => Promise.reject(new TypeError('Failed to fetch'));
/** Packets vanish for 5 s: no error, only a late answer. */
const silence = async (online: () => Promise<Response>) => {
  await new Promise((resolve) => setTimeout(resolve, 5_000));
  return online();
};
const waiting = () => screen.queryByTestId('uploads-wait');

const drop = (...names: string[]) =>
  fireEvent.drop(screen.getByTestId('upload-drop-zone'), {
    dataTransfer: {
      files: names.map((name) => new File(['content'], name, { type: 'application/pdf' })),
    },
  });
const shows = (text: string) =>
  waitFor(() => expect(screen.getByTestId('upload-progress')).toHaveTextContent(text));
const noProgress = () =>
  waitFor(() => expect(screen.queryByTestId('upload-progress')).not.toBeInTheDocument());

afterEach(() => {
  const { pendingUploads, cancelUpload } = useAttachmentStore.getState();
  act(() => Object.keys(pendingUploads).forEach(cancelUpload));
  vi.useRealTimers();
  useToastStore.setState({ toasts: [] });
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe('AC-916: while uploads run, every view shows how far they are', () => {
  it('counts all files, waiting ones too, and goes on after a switch of the view', async () => {
    const { router, transfer } = await openProject();
    expect(screen.queryByTestId('upload-progress')).not.toBeInTheDocument();

    drop('1.pdf', '2.pdf', '3.pdf', '4.pdf', '5.pdf');
    await shows('0 von 5 · 0 %');
    (await transfer(1)).send(0.5);
    await shows('0 von 5 · 10 %');
    (await transfer(1)).arrive();
    await shows('1 von 5 · 20 %');

    await act(async () => void router.navigate('/kanban'));
    await screen.findByTestId('kanban-board');
    await shows('1 von 5 · 20 %');
    (await transfer(2)).send(0.5);
    await shows('1 von 5 · 30 %');

    for (const n of [2, 3, 4, 5]) (await transfer(n)).arrive();
    await noProgress();
  });

  it('starts from zero for files picked after the others have arrived', async () => {
    const { transfer } = await openProject();
    drop('1.pdf');
    (await transfer(1)).arrive();
    await noProgress();

    drop('2.pdf');

    await shows('0 von 1 · 0 %');
  });

  it('counts no failed file, until it is started again', async () => {
    const { transfer } = await openProject();
    drop('1.pdf', '2.pdf');
    (await transfer(2)).send(0.5);
    (await transfer(1)).send(0.8);
    (await transfer(1)).refuse();
    await shows('0 von 1 · 50 %');

    await userEvent.click(screen.getByRole('button', { name: 'Erneut versuchen' }));

    await shows('0 von 2 · 25 %');
  });
});

describe('AC-968: the connection is lost while uploads run', () => {
  const TEN_MINUTES = 600_000;
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));

  it('all files wait, on every view, and arrive once it is back', async () => {
    const { router, transfer, completed } = await openProject();
    drop('1.pdf', '2.pdf', '3.pdf', '4.pdf');
    (await transfer(1)).send(0.8);
    (await transfer(2)).send(0.8);
    await shows('0 von 4 · 40 %');

    const { tried, comeBack } = loseApp(noConnection);
    (await transfer(1)).breakOff();
    (await transfer(2)).breakOff();
    await waitFor(() => expect(waiting()).toBeInTheDocument());
    await act(async () => void router.navigate('/kanban'));
    await screen.findByTestId('kanban-board');
    await pass(TEN_MINUTES);

    expect(waiting()).toHaveTextContent(
      'Verbindung unterbrochen. Die Uploads gehen von selbst weiter, solange die App offen bleibt.',
    );
    // What was sent of the two is lost.
    await shows('0 von 4 · 0 %');
    expect(screen.queryByTestId('upload-failed-row')).not.toBeInTheDocument();
    expect(tried).toEqual([]);
    // They still count as running (AC-879).
    expect(reloadAsks()).toBe(true);

    comeBack();
    await pass(5_000);
    expect(waiting()).not.toBeInTheDocument();
    for (const n of [3, 4, 5, 6]) (await transfer(n)).arrive();
    await noProgress();
    expect(completed()).toEqual(['id-1.pdf', 'id-2.pdf', 'id-3.pdf', 'id-4.pdf']);
  });

  it.each([
    ['has no connection', noConnection],
    ['stays silent for 5 s', silence],
  ])('a file goes on however often the app %s', async (_case, answer) => {
    const { transfer, completed } = await openProject();
    drop('1.pdf');

    for (const n of [1, 2, 3, 4]) {
      const broken = await transfer(n);
      const { comeBack } = loseApp(answer);
      broken.breakOff();
      await waitFor(() => expect(waiting()).toBeInTheDocument());
      comeBack();
      await pass(6_000);
    }

    (await transfer(5)).arrive();
    await noProgress();
    expect(completed()).toEqual(['id-1.pdf']);
  });

  it.each([
    ['the proxy answers for the app', () => new Response('<h1>Bad Gateway</h1>', { status: 502 })],
    ['the answer is cut off', () => new Response('{"id":')],
  ])('a file whose content had arrived is not sent again after %s', async (_case, answer) => {
    const { transfer, transfers, completed } = await openProject();
    drop('1.pdf');
    const first = await transfer(1);
    first.send(1);

    const { comeBack } = loseApp(async () => answer());
    first.arrive();
    await waitFor(() => expect(waiting()).toBeInTheDocument());
    await pass(40_000);
    await shows('0 von 1 · 100 %');

    comeBack();
    await pass(5_000);
    await noProgress();
    expect(completed()).toEqual(['id-1.pdf']);
    expect(transfers).toHaveLength(1);
  });

  it('a session that ended meanwhile leads to the login screen, and nothing is sent', async () => {
    const { transfer } = await openProject();
    drop('1.pdf', '2.pdf', '3.pdf');
    const first = await transfer(1);
    let answer = noConnection;
    const { tried } = loseApp(() => answer());
    first.breakOff();
    await waitFor(() => expect(waiting()).toBeInTheDocument());

    answer = async () => json({ code: 'SESSION_EXPIRED' }, 401);
    await pass(5_000);
    expect(await screen.findByTestId('login-form')).toBeInTheDocument();
    answer = noConnection;
    await pass(60_000);

    expect(screen.getByTestId('login-form')).toBeInTheDocument();
    expect(tried).toEqual([]);
  });
});

describe('AC-832: a failed upload on another view', () => {
  /** An upload fails after the user has left the project for the board. */
  async function failOnTheBoard() {
    const { router, transfer } = await openProject();
    drop('plan.pdf');
    const first = await transfer(1);
    await act(async () => void router.navigate('/kanban'));
    await screen.findByTestId('kanban-board');
    first.refuse();
    const row = await screen.findByTestId('upload-failed-row');
    expect(row).toHaveTextContent(/plan\.pdf.*Übertragung fehlgeschlagen/);
    return { row, transfer };
  }
  const noRow = () => expect(screen.queryByTestId('upload-failed-row')).not.toBeInTheDocument();

  it('is shown once, and can be started again there', async () => {
    const { row, transfer } = await failOnTheBoard();
    expect(screen.getAllByText(/plan\.pdf/)).toHaveLength(1);

    await userEvent.click(within(row).getByRole('button', { name: 'Erneut versuchen' }));
    noRow();
    (await transfer(2)).arrive();

    expect(await screen.findByText('Hochgeladen: plan.pdf')).toBeInTheDocument();
  });

  it('can be dismissed there', async () => {
    const { row } = await failOnTheBoard();

    await userEvent.click(within(row).getByRole('button', { name: 'Verwerfen' }));

    noRow();
  });
});
