/**
 * The Export dialog (ui/daten.md §8.11.1). Drives the real `exportJobStore`;
 * the e2e (`e2e/daten-jobs.spec.ts`) covers progress and download.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { exportJobApi, type ApiResult, type DataExchangeJobDto } from '@/api/client';
import { useExportJobStore } from '@/state/exportJobStore';
import * as sessionExpired from '@/state/sessionExpired';
import { useToastStore } from '@/state/toastStore';
import { VollstaendigerExportDialog } from '@/ui/management/VollstaendigerExportDialog';

function makeJob(overrides: Partial<DataExchangeJobDto> = {}): DataExchangeJobDto {
  return {
    id: 'job-1',
    kind: 'export',
    status: 'running',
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
    missingFiles: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  useExportJobStore.getState().__resetForTests();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useExportJobStore.getState().__resetForTests();
});

describe('VollstaendigerExportDialog — preflight', () => {
  it('AC-432: states that the Papierkorb is not exported', () => {
    render(<VollstaendigerExportDialog onClose={vi.fn()} />);
    expect(screen.getByTestId('export-job-preflight')).toHaveTextContent(/ohne Papierkorb/i);
  });

  it('#1516: warns that the archive is not encrypted', () => {
    render(<VollstaendigerExportDialog onClose={vi.fn()} />);
    expect(screen.getByTestId('export-job-preflight')).toHaveTextContent(
      /nicht verschlüsselt und enthält alle Kundendaten/,
    );
  });
});

describe('VollstaendigerExportDialog — a fresh open over an earlier export', () => {
  it('AC-823: after Start, the earlier download is not offered while the new job is created', () => {
    // The create discards the earlier export's archive; offering its
    // download meanwhile would point at an archive that is being deleted.
    useExportJobStore.setState({ job: makeJob({ id: 'old', status: 'ready' }), start: vi.fn() });
    render(<VollstaendigerExportDialog onClose={vi.fn()} />);

    fireEvent.click(screen.getByTestId('export-job-start'));

    expect(screen.queryByTestId('export-job-ready')).not.toBeInTheDocument();
    expect(screen.queryByTestId('export-job-download')).not.toBeInTheDocument();
    expect(screen.getByTestId('export-job-start')).toBeDisabled();

    act(() => {
      useExportJobStore.setState({ job: makeJob({ id: 'new', status: 'pending' }) });
    });
    expect(screen.getByTestId('export-job-progress')).toBeInTheDocument();
  });
});

describe('VollstaendigerExportDialog — a failed start (#1390)', () => {
  const SERVER_FAILURE: ApiResult<DataExchangeJobDto> = {
    ok: false,
    error: { code: 'SERVER_ERROR', message: 'Ein interner Fehler ist aufgetreten.' },
    category: 'server_error',
    sessionExpired: false,
  };

  // Drives the real store; only the request is stubbed.
  let failStart: (result: ApiResult<DataExchangeJobDto>) => void;
  beforeEach(() => {
    useToastStore.setState({ toasts: [] });
    vi.spyOn(exportJobApi, 'create').mockReturnValue(
      new Promise((resolve) => {
        failStart = resolve;
      }),
    );
    // Undo the action stubs of the tests above.
    useExportJobStore.setState(useExportJobStore.getInitialState());
  });

  it('shows the message and lets the user retry', async () => {
    useExportJobStore.setState({ job: makeJob({ id: 'old', status: 'ready' }) });
    render(<VollstaendigerExportDialog onClose={vi.fn()} />);

    fireEvent.click(screen.getByTestId('export-job-start'));
    await act(async () => failStart(SERVER_FAILURE));

    expect(screen.getByRole('alert')).toHaveTextContent('Ein interner Fehler ist aufgetreten.');
    expect(useToastStore.getState().toasts).toEqual([]);
    expect(screen.getByTestId('export-job-start')).toBeEnabled();
  });

  it('still shows the message when the dialog was closed meanwhile', async () => {
    const { unmount } = render(<VollstaendigerExportDialog onClose={vi.fn()} />);

    fireEvent.click(screen.getByTestId('export-job-start'));
    unmount();
    await act(async () => failStart(SERVER_FAILURE));

    expect(useToastStore.getState().toasts.map((t) => [t.kind, t.message])).toEqual([
      ['error', 'Ein interner Fehler ist aufgetreten.'],
    ]);
  });

  it('shows no message when the session expired: the login says it', async () => {
    vi.spyOn(sessionExpired, 'handleSessionExpired').mockReturnValue();
    render(<VollstaendigerExportDialog onClose={vi.fn()} />);

    fireEvent.click(screen.getByTestId('export-job-start'));
    await act(async () => failStart({ ...SERVER_FAILURE, sessionExpired: true }));

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

it('AC-587: an export that fails while the dialog is open shows its reason', () => {
  useExportJobStore.setState({ job: makeJob({ status: 'running' }) });
  render(<VollstaendigerExportDialog onClose={vi.fn()} />);

  act(() => {
    useExportJobStore.setState({
      job: makeJob({ status: 'failed', errorDetail: 'Tresor nicht erreichbar' }),
    });
  });

  expect(screen.getByTestId('export-job-error')).toHaveTextContent('Tresor nicht erreichbar');
});

it('AC-908: a ready export says which files its archive lacks beside the download', () => {
  useExportJobStore.setState({ job: makeJob({ status: 'running' }) });
  render(<VollstaendigerExportDialog onClose={vi.fn()} />);
  const ready = makeJob({ status: 'ready', filesTotal: 340 });

  act(() => useExportJobStore.setState({ job: ready }));
  expect(screen.getByTestId('export-job-download')).toBeInTheDocument();
  expect(screen.queryByTestId('missing-files')).not.toBeInTheDocument();

  const missingFiles = [
    { fileName: 'a.jpg', project: '2026-009 Hof' },
    { fileName: 'b.pdf', project: '2026-011 Gastraum' },
  ];
  act(() => useExportJobStore.setState({ job: { ...ready, missingFiles } }));
  expect(screen.getByTestId('export-job-download')).toBeInTheDocument();
  const notice = screen.getByTestId('missing-files');
  expect(notice).toHaveTextContent(
    'In diesem Export fehlen 2 von 340 Dateien. Alles andere ist enthalten.',
  );
  expect(notice).toHaveTextContent('a.jpg – 2026-009 Hof');
  expect(notice).toHaveTextContent('b.pdf – 2026-011 Gastraum');
});
