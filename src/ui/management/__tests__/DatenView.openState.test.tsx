/**
 * What the Daten view shows of the latest export when it opens and
 * while it is open (ui/daten.md §8.11).
 *
 * The store and dialog are real; only the requests and the realtime
 * connection are stubbed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act, fireEvent } from '@testing-library/react';
import type { ApiResult, AuthUser, DataExchangeJobDto } from '@/api/client';
import { DATA_EXCHANGE_JOB_CHANGED } from '@/config/sseEvents';

const exportGetLatestMock = vi.fn<() => Promise<ApiResult<{ job: DataExchangeJobDto | null }>>>();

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
const { DatenView } = await import('@/ui/management/DatenView');

function ok<T>(data: T): ApiResult<T> {
  return { ok: true, data };
}

function makeJob(overrides: Partial<DataExchangeJobDto>): DataExchangeJobDto {
  return {
    id: 'job-1',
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
  sseHandlers.clear();
  useExportJobStore.getState().__resetForTests();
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

  it('#1638: shows the progress as it advances after the dialog is closed', async () => {
    const job = makeJob({ status: 'running', filesTotal: 340, filesDone: 12 });
    exportGetLatestMock.mockResolvedValue(ok({ job }));
    render(<DatenView />);
    fireEvent.click(await screen.findByTestId('export-job-close'));
    expect(screen.getByTestId('export-job-status')).toHaveTextContent(
      'Export läuft: 12 / 340 Dateien',
    );

    exportGetLatestMock.mockResolvedValue(ok({ job: { ...job, filesDone: 13 } }));
    await act(async () => sseHandlers.get(DATA_EXCHANGE_JOB_CHANGED)!.forEach((h) => h()));
    expect(screen.getByTestId('export-job-status')).toHaveTextContent(
      'Export läuft: 13 / 340 Dateien',
    );
  });

  it.each([
    ['pending', 'ready'],
    ['running', 'failed'],
  ] as const)(
    '#1638: a %s export is named and the button opens its progress; once %s, a new export',
    async (status, endStatus) => {
      const job = makeJob({ status });
      exportGetLatestMock.mockResolvedValue(ok({ job }));
      render(<DatenView />);
      fireEvent.click(await screen.findByTestId('export-job-close'));
      expect(screen.getByTestId('export-job-status')).toHaveTextContent('Export läuft');

      fireEvent.click(screen.getByRole('button', { name: 'Fortschritt anzeigen' }));
      expect(screen.getByTestId('export-job-progress')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('export-job-close'));

      exportGetLatestMock.mockResolvedValue(ok({ job: { ...job, status: endStatus } }));
      await act(async () => sseHandlers.get(DATA_EXCHANGE_JOB_CHANGED)!.forEach((h) => h()));
      fireEvent.click(screen.getByRole('button', { name: 'Export' }));
      expect(screen.getByTestId('export-job-preflight')).toBeInTheDocument();
    },
  );
});
