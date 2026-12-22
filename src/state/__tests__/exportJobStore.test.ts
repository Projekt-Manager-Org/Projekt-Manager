/** exportJobStore — start errors and the refetch race (ui/daten.md §8.11.1). */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ApiResult, DataExchangeJobDto } from '@/api/client';

type LatestResult = ApiResult<{ job: DataExchangeJobDto | null }>;

const getLatestMock = vi.fn<() => Promise<LatestResult>>();
const createMock = vi.fn<() => Promise<ApiResult<DataExchangeJobDto>>>();

vi.mock('@/api/client', async (importActual) => ({
  ...((await importActual()) as Record<string, unknown>),
  exportJobApi: { getLatest: () => getLatestMock(), create: () => createMock() },
}));

let sendJobChanged = (): void => {};
vi.mock('@/sse/client', () => ({
  onSseEvent: (_name: string, handler: () => void) => {
    sendJobChanged = handler;
    return () => {};
  },
}));

const { useExportJobStore } = await import('@/state/exportJobStore');

function makeJob(overrides: Partial<DataExchangeJobDto>): DataExchangeJobDto {
  return {
    id: 'export-job',
    kind: 'export',
    status: 'pending',
    filesTotal: 0,
    filesDone: 0,
    bytesTotal: 0,
    bytesDone: 0,
    currentItem: null,
    errorDetail: null,
    createdAt: '2026-05-25T10:00:00.000Z',
    updatedAt: '2026-05-25T10:00:00.000Z',
    startedAt: null,
    finishedAt: null,
    archiveAvailable: true,
    ...overrides,
  };
}

beforeEach(() => {
  getLatestMock.mockReset();
  createMock.mockReset();
  useExportJobStore.getState().__resetForTests();
});

describe('exportJobStore — start()', () => {
  it('AC-755: keeps the message when the active job cannot be fetched (#1390)', async () => {
    createMock.mockResolvedValueOnce({
      ok: false,
      error: { code: 'EXPORT_JOB_ACTIVE', message: 'Es läuft bereits ein Export.' },
      category: 'server_error',
      sessionExpired: false,
    });
    getLatestMock.mockResolvedValueOnce({
      ok: false,
      error: { code: 'SERVER_ERROR', message: 'Serverfehler.' },
      category: 'server_error',
      sessionExpired: false,
    });

    await useExportJobStore.getState().start();

    expect(useExportJobStore.getState().startError).toBe('Serverfehler.');
  });

  it('#881: a refetch started before start() resolves cannot overwrite the job it created', async () => {
    // The create discards the earlier job's archive and signals it before
    // the new row exists; a refetch from that frame returns the earlier job.
    const earlier = makeJob({ id: 'earlier', status: 'ready' });
    const created = makeJob({ id: 'created', status: 'pending' });
    getLatestMock.mockResolvedValueOnce({ ok: true, data: { job: earlier } });
    const unsubscribe = useExportJobStore.getState().subscribe();
    await vi.waitFor(() => expect(useExportJobStore.getState().job).toEqual(earlier));

    let resolveStale!: (result: LatestResult) => void;
    const stale = new Promise<LatestResult>((resolve) => {
      resolveStale = resolve;
    });
    getLatestMock.mockReturnValueOnce(stale);
    sendJobChanged();
    createMock.mockResolvedValueOnce({ ok: true, data: created });
    await useExportJobStore.getState().start();

    resolveStale({ ok: true, data: { job: earlier } });
    await stale;
    await Promise.resolve();

    expect(useExportJobStore.getState().job).toEqual(created);
    unsubscribe();
  });
});
