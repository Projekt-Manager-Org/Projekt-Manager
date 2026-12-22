/**
 * importJobStore — start errors, the refetch race and the interrupted upload
 * (ui/daten.md §8.11.2).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ApiResult, DataExchangeJobDto } from '@/api/client';

type LatestResult = ApiResult<{ job: DataExchangeJobDto | null }>;
interface PatchResult {
  ok: boolean;
  status: number;
  offset: number;
}

const getLatestMock = vi.fn<() => Promise<LatestResult>>();
const createMock = vi.fn<() => Promise<ApiResult<DataExchangeJobDto>>>();
const patchChunkMock = vi.fn<(args: { offset: number; chunk: Blob }) => Promise<PatchResult>>();

vi.mock('@/api/client', async (importActual) => ({
  ...((await importActual()) as Record<string, unknown>),
  importJobApi: {
    getLatest: () => getLatestMock(),
    create: () => createMock(),
    headOffset: async () => ({ ok: true, status: 200, offset: 0, length: ARCHIVE_BYTES }),
    patchChunk: (_id: string, args: { offset: number; chunk: Blob }) => patchChunkMock(args),
  },
}));

let sendJobChanged = (): void => {};
vi.mock('@/sse/client', () => ({
  onSseEvent: (_name: string, handler: () => void) => {
    sendJobChanged = handler;
    return () => {};
  },
}));

const { useImportJobStore } = await import('@/state/importJobStore');

const ARCHIVE_BYTES = 5 * 1024;

function makeArchive(): File {
  return new File([new Uint8Array(ARCHIVE_BYTES)], 'takeout.zip', { type: 'application/zip' });
}

function makeJob(overrides: Partial<DataExchangeJobDto>): DataExchangeJobDto {
  return {
    id: 'import-job',
    kind: 'import',
    status: 'pending',
    filesTotal: 0,
    filesDone: 0,
    bytesTotal: ARCHIVE_BYTES,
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
  patchChunkMock.mockReset();
  useImportJobStore.getState().__resetForTests();
});

describe('importJobStore — create()', () => {
  it('AC-755: keeps the message when the active job cannot be fetched (#1390)', async () => {
    createMock.mockResolvedValueOnce({
      ok: false,
      error: { code: 'IMPORT_JOB_ACTIVE', message: 'Es läuft bereits ein Import.' },
      category: 'server_error',
      sessionExpired: false,
    });
    getLatestMock.mockResolvedValueOnce({
      ok: false,
      error: { code: 'NETWORK_ERROR', message: 'Netzwerkfehler.' },
      category: 'network',
      sessionExpired: false,
    });

    await useImportJobStore.getState().create({ file: makeArchive(), override: true, phrase: 'X' });

    expect(useImportJobStore.getState().createError).toBe('Netzwerkfehler.');
  });

  it('#881: a refetch started before create() resolves cannot overwrite the job it created', async () => {
    // The create discards the earlier job's archive and signals it before
    // the new row exists; a refetch from that frame returns the earlier job.
    const earlier = makeJob({ id: 'earlier', status: 'ready' });
    const created = makeJob({ id: 'created', status: 'pending' });
    getLatestMock.mockResolvedValueOnce({ ok: true, data: { job: earlier } });
    const unsubscribe = useImportJobStore.getState().subscribe();
    await vi.waitFor(() => expect(useImportJobStore.getState().job).toEqual(earlier));

    let resolveStale!: (result: LatestResult) => void;
    const stale = new Promise<LatestResult>((resolve) => {
      resolveStale = resolve;
    });
    getLatestMock.mockReturnValueOnce(stale);
    sendJobChanged();
    createMock.mockResolvedValueOnce({ ok: true, data: created });
    await useImportJobStore.getState().create({ file: makeArchive(), override: true, phrase: 'x' });

    resolveStale({ ok: true, data: { job: earlier } });
    await stale;
    await Promise.resolve();

    expect(useImportJobStore.getState().job).toEqual(created);
    unsubscribe();
  });
});

describe('AC-611: importJobStore — what tells an upload apart from an interrupted one', () => {
  it.each([
    ['completes', { ok: true, status: 200, offset: ARCHIVE_BYTES }],
    ['gives up', { ok: false, status: 0, offset: 0 }],
  ])('reports uploading while upload() runs, not once it %s', async (_label, answer) => {
    useImportJobStore.setState({ job: makeJob({}) });
    let duringUpload: boolean | undefined;
    patchChunkMock.mockImplementation(async () => {
      duringUpload = useImportJobStore.getState().uploading;
      return answer;
    });

    await useImportJobStore.getState().upload(makeArchive());

    expect(duringUpload).toBe(true);
    expect(useImportJobStore.getState().uploading).toBe(false);
  });

  it("landing a different job drops this page's offset of the earlier one", async () => {
    useImportJobStore.setState({
      job: makeJob({ id: 'uploaded-earlier', status: 'ready' }),
      uploadOffset: ARCHIVE_BYTES,
    });
    const other = makeJob({ id: 'other-tab', status: 'pending' });
    getLatestMock.mockResolvedValue({ ok: true, data: { job: other } });

    const unsubscribe = useImportJobStore.getState().subscribe();

    await vi.waitFor(() => expect(useImportJobStore.getState().job).toEqual(other));
    expect(useImportJobStore.getState().uploadOffset).toBe(0);
    unsubscribe();
  });
});
