/**
 * What the Daten view shows of the latest export and import when it opens and
 * while it is open (ui/daten.md §8.11).
 *
 * The stores and dialogs are real; only the requests and the realtime
 * connection are stubbed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import type { ApiResult, AuthUser, DataExchangeJobDto } from '@/api/client';
import { DATA_EXCHANGE_JOB_CHANGED } from '@/config/sseEvents';

const exportGetLatestMock = vi.fn<() => Promise<ApiResult<{ job: DataExchangeJobDto | null }>>>();
const importGetLatestMock = vi.fn<() => Promise<ApiResult<{ job: DataExchangeJobDto | null }>>>();

vi.mock('@/api/client', async (importActual) => {
  const actual = (await importActual()) as Record<string, unknown>;
  return {
    ...actual,
    storageUsageApi: {
      getGlobal: vi.fn().mockResolvedValue({
        ok: true,
        data: { ready: { plaintext: 0, ciphertext: 0 }, hidden: { plaintext: 0, ciphertext: 0 } },
      }),
    },
    exportJobApi: {
      getLatest: () => exportGetLatestMock(),
      create: vi.fn(),
      downloadPath: (id: string) => `/api/export-jobs/${id}/download`,
    },
    importJobApi: {
      getLatest: () => importGetLatestMock(),
      create: vi.fn(),
      headOffset: vi.fn(),
      patchChunk: vi.fn(),
    },
  };
});

const sseHandlers = new Map<string, Set<() => void>>();
vi.mock('@/sse/client', () => ({
  onSseEvent: (name: string, handler: () => void) => {
    const handlers = sseHandlers.get(name) ?? new Set();
    sseHandlers.set(name, handlers.add(handler));
    return () => handlers.delete(handler);
  },
}));

const { useAuthStore } = await import('@/state/authStore');
const { useExportJobStore } = await import('@/state/exportJobStore');
const { useImportJobStore } = await import('@/state/importJobStore');
const { DatenView } = await import('@/ui/management/DatenView');

function ok<T>(data: T): ApiResult<T> {
  return { ok: true, data };
}

function makeJob(overrides: Partial<DataExchangeJobDto>): DataExchangeJobDto {
  return {
    id: 'job-1',
    kind: 'export',
    status: 'ready',
    filesTotal: 0,
    filesDone: 0,
    bytesTotal: 0,
    bytesDone: 0,
    currentItem: null,
    errorDetail: null,
    createdAt: '2026-05-25T00:00:00.000Z',
    updatedAt: '2026-05-25T00:00:00.000Z',
    startedAt: null,
    finishedAt: null,
    archiveAvailable: true,
    missingFiles: [],
    ...overrides,
  };
}

function signInAsOwner(): void {
  const user: AuthUser = {
    id: 'u-1',
    username: 'test',
    displayName: 'Test User',
    roles: ['owner'],
    email: null,
    themePreference: 'system',
    pushMuted: false,
  };
  useAuthStore.setState({ authUser: user, authError: null, sessionChecked: true });
}

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  exportGetLatestMock.mockReset().mockResolvedValue(ok({ job: null }));
  importGetLatestMock.mockReset().mockResolvedValue(ok({ job: null }));
  sseHandlers.clear();
  useExportJobStore.getState().__resetForTests();
  useImportJobStore.getState().__resetForTests();
  signInAsOwner();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useAuthStore.setState({ authUser: null, authError: null, sessionChecked: true });
});

describe('DatenView — the latest export', () => {
  it('AC-823: the download goes when the archive is deleted, while the view is open', async () => {
    const job = makeJob({ status: 'ready', archiveAvailable: true });
    exportGetLatestMock.mockResolvedValue(ok({ job }));
    render(<DatenView />);
    expect(await screen.findByTestId('export-job-download')).toBeInTheDocument();

    exportGetLatestMock.mockResolvedValue(ok({ job: { ...job, archiveAvailable: false } }));
    await act(async () => sseHandlers.get(DATA_EXCHANGE_JOB_CHANGED)!.forEach((h) => h()));

    expect(screen.queryByTestId('export-job-download')).not.toBeInTheDocument();
  });

  it('AC-908: names the files its archive lacks while the download is offered', async () => {
    const missingFiles = [{ fileName: 'a.jpg', project: '2026-009 Hof' }];
    const job = makeJob({ status: 'ready', filesTotal: 340, missingFiles });
    exportGetLatestMock.mockResolvedValue(ok({ job }));
    render(<DatenView />);

    expect(await screen.findByTestId('export-job-download')).toBeInTheDocument();
    const notice = screen.getByTestId('missing-files');
    expect(notice).toHaveTextContent('In diesem Export fehlt 1 von 340 Dateien.');
    expect(notice).toHaveTextContent('a.jpg – 2026-009 Hof');

    exportGetLatestMock.mockResolvedValue(ok({ job: { ...job, archiveAvailable: false } }));
    await act(async () => sseHandlers.get(DATA_EXCHANGE_JOB_CHANGED)!.forEach((h) => h()));
    expect(screen.queryByTestId('missing-files')).not.toBeInTheDocument();
  });

  it('AC-587: a failed export shows its reason', async () => {
    exportGetLatestMock.mockResolvedValue(
      ok({ job: makeJob({ status: 'failed', errorDetail: 'Datei unlesbar' }) }),
    );

    render(<DatenView />);

    expect(await screen.findByTestId('export-job-status')).toHaveTextContent('Datei unlesbar');
  });
});

describe('DatenView — the latest import', () => {
  const IMPORT = { id: 'i-1', kind: 'import' } as const;

  it.each([
    ['ready', 'Import abgeschlossen'],
    ['failed', 'Datei ungültig'],
  ] as const)(
    'AC-825: shows the result of an ended import (%s) until the user closes it',
    async (status, result) => {
      const job = makeJob({
        ...IMPORT,
        status,
        errorDetail: status === 'failed' ? 'Datei ungültig' : null,
      });
      importGetLatestMock.mockResolvedValue(ok({ job }));
      const { unmount } = render(<DatenView />);
      expect(await screen.findByTestId('import-job-dialog')).toHaveTextContent(result);

      // One result by its button, the other by Escape: both close it.
      if (status === 'ready') fireEvent.click(screen.getByTestId('import-job-close'));
      else fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.queryByTestId('import-job-dialog')).not.toBeInTheDocument();
      unmount();
      // The store keeps the job, so the revisit decides on its first render.
      render(<DatenView />);

      expect(screen.queryByTestId('import-job-dialog')).not.toBeInTheDocument();
    },
  );

  it('AC-825: cancelling a new import does not hide the unseen result of the last one (#1390)', async () => {
    const running = makeJob({ ...IMPORT, status: 'running' });
    importGetLatestMock.mockResolvedValue(ok({ job: running }));
    const { unmount } = render(<DatenView />);
    await screen.findByTestId('import-job-processing');
    fireEvent.keyDown(document, { key: 'Escape' });
    // It ends while its dialog is closed.
    const failed = { ...running, status: 'failed' as const, errorDetail: 'boom' };
    importGetLatestMock.mockResolvedValue(ok({ job: failed }));
    act(() => useImportJobStore.setState({ job: failed }));

    fireEvent.change(screen.getByTestId('data-import-file-input'), {
      target: { files: [new File(['x'], 'neu.zip')] },
    });
    fireEvent.click(screen.getByTestId('import-job-cancel'));
    unmount();
    render(<DatenView />);

    expect(screen.getByTestId('import-job-error')).toHaveTextContent('boom');
  });

  it.each(['pending', 'running'] as const)(
    '#1390: closing a %s import does not hide it on a revisit',
    async (status) => {
      importGetLatestMock.mockResolvedValue(ok({ job: makeJob({ ...IMPORT, status }) }));
      const { unmount } = render(<DatenView />);
      await screen.findByTestId('import-job-dialog');
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.queryByTestId('import-job-dialog')).not.toBeInTheDocument();
      unmount();

      render(<DatenView />);

      expect(screen.getByTestId('import-job-dialog')).toBeInTheDocument();
    },
  );
});
