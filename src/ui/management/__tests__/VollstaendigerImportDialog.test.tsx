/**
 * The Import dialog (ui/daten.md §8.11.2). Drives the real `importJobStore`;
 * the e2e (`e2e/daten-jobs.spec.ts`) covers progress and the continued upload.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { importJobApi, type ApiResult } from '@/api/client';
import { RESTORE_CONFIRMATION_PHRASE } from '@/config/dataExchangeConfig';
import { useImportJobStore, type DataExchangeJobDto } from '@/state/importJobStore';
import * as sessionExpired from '@/state/sessionExpired';
import { useToastStore } from '@/state/toastStore';
import { VollstaendigerImportDialog } from '@/ui/management/VollstaendigerImportDialog';

function makeJob(overrides: Partial<DataExchangeJobDto> = {}): DataExchangeJobDto {
  return {
    id: 'job-1',
    kind: 'import',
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

function makeFile(): File {
  return new File([new Uint8Array(2048)], 'takeout.zip', { type: 'application/zip' });
}

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  useImportJobStore.getState().__resetForTests();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useImportJobStore.getState().__resetForTests();
});

describe('VollstaendigerImportDialog — confirmation', () => {
  it('AC-824: starts the import only while the typed text matches the phrase', async () => {
    const create = vi.fn(async () => {});
    useImportJobStore.setState({ create, upload: vi.fn(async () => {}) });
    render(<VollstaendigerImportDialog file={makeFile()} onClose={vi.fn()} />);
    const input = screen.getByTestId('import-job-phrase-input');
    const tryStart = async () => {
      await act(async () => {
        fireEvent.keyDown(input, { key: 'Enter' });
        fireEvent.click(screen.getByTestId('import-job-start'));
      });
    };

    await tryStart();
    for (const typed of [
      RESTORE_CONFIRMATION_PHRASE.slice(0, -1),
      RESTORE_CONFIRMATION_PHRASE.toLowerCase(),
      `${RESTORE_CONFIRMATION_PHRASE}!`,
    ]) {
      fireEvent.change(input, { target: { value: typed } });
      await tryStart();
    }
    expect(create).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: RESTORE_CONFIRMATION_PHRASE } });
    await tryStart();
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('AC-432: warns that the restore deletes the Papierkorb', () => {
    render(<VollstaendigerImportDialog file={makeFile()} onClose={vi.fn()} />);
    expect(screen.getByTestId('import-job-confirm')).toHaveTextContent(
      /unwiderruflich gelöscht, auch Benutzer und Papierkorb/,
    );
  });

  it('#1516: says before the confirmation that a newer issued or cancelled invoice gets the import refused', () => {
    render(<VollstaendigerImportDialog file={makeFile()} onClose={vi.fn()} />);
    expect(screen.getByTestId('import-job-confirm')).toHaveTextContent(
      /hier seit dem Export eine Rechnung ausgestellt oder storniert.* Import abgelehnt.*Zur Bestätigung/,
    );
  });

  it.each(['ready', 'failed'] as const)(
    'AC-605: a picked archive shows its confirmation, not the earlier result (%s)',
    (status) => {
      useImportJobStore.setState({ job: makeJob({ id: 'old-job', status }) });
      render(<VollstaendigerImportDialog file={makeFile()} onClose={vi.fn()} />);

      expect(screen.getByTestId('import-job-confirm')).toBeInTheDocument();
      const expectNoResult = () => {
        expect(screen.queryByTestId('import-job-summary')).not.toBeInTheDocument();
        expect(screen.queryByTestId('import-job-error')).not.toBeInTheDocument();
      };
      expectNoResult();

      // Nor between Start and the server's answer, when the old job is still the latest.
      const create = vi.fn(() => new Promise<void>(() => {}));
      act(() => useImportJobStore.setState({ create }));
      fireEvent.change(screen.getByTestId('import-job-phrase-input'), {
        target: { value: RESTORE_CONFIRMATION_PHRASE },
      });
      fireEvent.click(screen.getByTestId('import-job-start'));
      expect(create).toHaveBeenCalledTimes(1);
      expectNoResult();
    },
  );
});

describe('VollstaendigerImportDialog — a failed start (#1390)', () => {
  const NETWORK_FAILURE: ApiResult<DataExchangeJobDto> = {
    ok: false,
    error: { code: 'NETWORK_ERROR', message: 'Netzwerkfehler. Bitte Verbindung überprüfen.' },
    category: 'network',
    sessionExpired: false,
  };

  // Drives the real store; only the requests are stubbed.
  let failStart: (result: ApiResult<DataExchangeJobDto>) => void;
  beforeEach(() => {
    useToastStore.setState({ toasts: [] });
    vi.spyOn(importJobApi, 'create').mockReturnValue(
      new Promise((resolve) => {
        failStart = resolve;
      }),
    );
    // Undo the action stubs of the tests above.
    useImportJobStore.setState(useImportJobStore.getInitialState());
  });

  function clickStart(): void {
    fireEvent.change(screen.getByTestId('import-job-phrase-input'), {
      target: { value: RESTORE_CONFIRMATION_PHRASE },
    });
    fireEvent.click(screen.getByTestId('import-job-start'));
  }

  it('shows the message, lets the user retry and uploads nothing to an earlier import', async () => {
    const headOffset = vi.spyOn(importJobApi, 'headOffset');
    const patchChunk = vi.spyOn(importJobApi, 'patchChunk');
    const file = makeFile();
    // The size matches, so nothing but the failed start prevents the upload.
    useImportJobStore.setState({
      job: makeJob({ id: 'old-job', status: 'ready', bytesTotal: file.size }),
    });
    render(<VollstaendigerImportDialog file={file} onClose={vi.fn()} />);

    clickStart();
    await act(async () => failStart(NETWORK_FAILURE));

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Netzwerkfehler. Bitte Verbindung überprüfen.',
    );
    expect(useToastStore.getState().toasts).toEqual([]);
    expect(screen.getByTestId('import-job-start')).toBeEnabled();
    expect(headOffset).not.toHaveBeenCalled();
    expect(patchChunk).not.toHaveBeenCalled();
  });

  it('still shows the message when the dialog was closed meanwhile', async () => {
    const { unmount } = render(<VollstaendigerImportDialog file={makeFile()} onClose={vi.fn()} />);

    clickStart();
    unmount();
    await act(async () => failStart(NETWORK_FAILURE));

    expect(useToastStore.getState().toasts.map((t) => [t.kind, t.message])).toEqual([
      ['error', 'Netzwerkfehler. Bitte Verbindung überprüfen.'],
    ]);
  });

  it('shows no message when the session expired: the login says it', async () => {
    vi.spyOn(sessionExpired, 'handleSessionExpired').mockReturnValue();
    render(<VollstaendigerImportDialog file={makeFile()} onClose={vi.fn()} />);

    clickStart();
    await act(async () => failStart({ ...NETWORK_FAILURE, sessionExpired: true }));

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

/** Confirm a fresh import; `upload` is the store action the dialog then calls. */
async function startImport(upload: () => Promise<void>, onClose = vi.fn()): Promise<void> {
  const createSpy = vi.fn(async () => {
    useImportJobStore.setState({ job: makeJob({ status: 'pending', bytesTotal: 2048 }) });
  });
  useImportJobStore.setState({ create: createSpy, upload: vi.fn(upload) });
  render(<VollstaendigerImportDialog file={makeFile()} onClose={onClose} />);
  fireEvent.change(screen.getByTestId('import-job-phrase-input'), {
    target: { value: RESTORE_CONFIRMATION_PHRASE },
  });
  await act(async () => {
    fireEvent.click(screen.getByTestId('import-job-start'));
  });
}

describe('VollstaendigerImportDialog — Escape while uploading (AC-856)', () => {
  it('closes the dialog while this page uploads', async () => {
    const onClose = vi.fn();
    await startImport(() => {
      useImportJobStore.setState({ uploading: true });
      return new Promise<void>(() => {});
    }, onClose);

    fireEvent.keyDown(document, { key: 'Escape' });

    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('AC-611: VollstaendigerImportDialog — an interrupted upload', () => {
  const UPLOADING = 'Hochladen …';
  const INTERRUPTED = 'Upload unterbrochen. Zum Fortsetzen das Archiv über „Import“ erneut wählen.';

  it('is not reported while this page uploads', async () => {
    // The upload is still in flight: it never resolves in this test.
    await startImport(() => {
      useImportJobStore.setState({ uploading: true, uploadOffset: 1536 });
      return new Promise<void>(() => {});
    });

    expect(screen.getByRole('heading')).toHaveTextContent(UPLOADING);
  });

  it('is not reported once this page sent the last chunk', async () => {
    // The upload finished; the job row has not reached `running` yet.
    await startImport(async () => {
      useImportJobStore.setState({ uploadOffset: 2048 });
    });

    expect(screen.getByRole('heading')).toHaveTextContent(UPLOADING);
  });

  it('is reported on a page that did not start the upload', () => {
    useImportJobStore.setState({
      job: makeJob({ status: 'pending', bytesTotal: 4096, bytesDone: 1536 }),
    });
    render(<VollstaendigerImportDialog file={null} onClose={vi.fn()} />);

    expect(screen.getByRole('heading')).toHaveTextContent(INTERRUPTED);
  });

  it("is reported when this page's upload stops before it completes", async () => {
    // The store's upload loop gives up (network gone): it returns, the job stays pending.
    await startImport(async () => {
      useImportJobStore.setState({ uploadOffset: 1536 });
    });

    expect(screen.getByRole('heading')).toHaveTextContent(INTERRUPTED);
  });
});

it('AC-587: an import that fails while the dialog is open shows its reason', () => {
  useImportJobStore.setState({ job: makeJob({ status: 'running' }) });
  render(<VollstaendigerImportDialog file={null} onClose={vi.fn()} />);

  act(() => {
    useImportJobStore.setState({
      job: makeJob({ status: 'failed', errorDetail: 'Tresor nicht erreichbar' }),
    });
  });

  expect(screen.getByTestId('import-job-error')).toHaveTextContent('Tresor nicht erreichbar');
});

it('AC-911: the result of an import names the files its archive lacks', () => {
  const missingFiles = [{ fileName: 'a.jpg', project: '2026-009 Hof' }];
  useImportJobStore.setState({ job: makeJob({ status: 'ready', filesDone: 3, missingFiles }) });
  render(<VollstaendigerImportDialog file={null} onClose={vi.fn()} />);

  expect(screen.getByTestId('import-job-restored')).toHaveTextContent('3 Anhänge');
  const notice = screen.getByTestId('missing-files');
  expect(notice).toHaveTextContent('Im Archiv fehlt 1 Datei.');
  expect(notice).toHaveTextContent('a.jpg – 2026-009 Hof');
});
