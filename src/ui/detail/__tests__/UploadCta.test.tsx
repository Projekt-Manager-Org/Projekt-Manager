/**
 * UploadCta — failed uploads + "Erneut versuchen" retry.
 *
 * Covers AC-225: on any upload failure (network error, storage 4xx/5xx,
 * complete returning a conflict) the upload stays in the list as its own
 * row: the file name, a German error, a `Erneut versuchen` action that
 * restarts the flow from init, and dismiss. No silent retry.
 *
 * The flow is:
 *   1. user picks a file → init call is made
 *   2. init fails → the file's row shows the server-supplied German
 *      message (or the canonical fallback), plus Erneut versuchen
 *   3. user clicks Erneut versuchen → init is called again
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ApiResult, AttachmentInitResponse } from '@/api/client';
import type { Attachment, AttachmentLabel } from '@/domain/types';
import { ATTACHMENT_LABELS } from '@/domain/attachments';

type InitResult = ApiResult<AttachmentInitResponse>;

type InitInput = {
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  label: AttachmentLabel;
  hasThumbnail: boolean;
};

const initMock = vi.fn<(projectId: string, input: InitInput) => Promise<InitResult>>();
const completeMock = vi.fn();
function put(url: string, contentType: string) {
  return {
    url,
    headers: {
      'Content-Type': contentType,
      'Content-Length': '3',
      'Content-MD5': '1B2M2Y8AsgTpgAmY7PhCfg==',
    },
    expiresAt: '2026-04-20T10:05:00Z',
  };
}
const signMock = vi.fn(
  async (_projectId: string, _attachmentId: string, input: { thumbContentMd5?: string }) => ({
    ok: true as const,
    data: {
      originalUpload: put('https://storage/put', 'image/jpeg'),
      ...(input.thumbContentMd5
        ? { thumbnailUpload: put('https://storage/put-thumb', 'image/webp') }
        : {}),
    },
  }),
);
const listMock = vi.fn().mockResolvedValue({ ok: true, data: { data: [] } });

vi.mock('@/api/client', async (importActual) => {
  const actual = (await importActual()) as Record<string, unknown>;
  return {
    ...actual,
    attachmentApi: {
      list: (...args: unknown[]) => listMock(...args),
      initUpload: (...args: unknown[]) => initMock(...(args as Parameters<typeof initMock>)),
      signUpload: (...args: unknown[]) => signMock(...(args as Parameters<typeof signMock>)),
      completeUpload: (...args: unknown[]) => completeMock(...args),
      delete: vi.fn(),
      downloadUrl: vi.fn(),
      bulkFetch: vi.fn(),
    },
    authApi: {
      login: vi.fn(),
      logout: vi.fn(),
      me: vi.fn().mockResolvedValue({ ok: false }),
    },
  };
});

const { UploadCta } = await import('@/ui/detail/UploadCta');
const { useAuthStore } = await import('@/state/authStore');
const { useAttachmentStore } = await import('@/state/attachmentStore');

function makeAttachment(): Attachment {
  return {
    id: 'att-new',
    projectId: 'p-42',
    status: 'pending',
    kind: 'photo',
    label: 'foto',
    fileName: 'photo.jpg',
    mimeType: 'image/jpeg',
    sizeBytes: 100_000,
    originalKey: 'proj/p-42/att-new/o.jpg',
    thumbKey: 'proj/p-42/att-new/thumb.webp',
    hasThumbnail: true,
    hiddenAt: null,
    createdAt: '2026-04-20T10:00:00Z',
    createdBy: { id: 'u-1', displayName: 'Test User' },
  };
}

beforeEach(() => {
  initMock.mockReset();
  completeMock.mockReset();
  useAttachmentStore.setState({ byProject: {}, pendingUploads: {} });
  useAuthStore.setState({
    authUser: {
      id: 'u-1',
      username: 'owner',
      displayName: 'Owner',
      roles: ['owner'],
      email: null,
      themePreference: 'system',
      pushMuted: false,
    },
    authError: null,
    sessionChecked: true,
  });
});

// An upload outlives its test unless stopped: a later test's mocks would
// count its calls (#853). `runUpload` re-checks the abort before every API call.
afterEach(() => {
  const { pendingUploads, cancelUpload } = useAttachmentStore.getState();
  Object.keys(pendingUploads).forEach(cancelUpload);
});

async function pickFile(name = 'photo.jpg'): Promise<void> {
  const input = screen.getByTestId('attachment-photo-input') as HTMLInputElement;
  const file = new File([new Uint8Array([1, 2, 3])], name, { type: 'image/jpeg' });
  await userEvent.upload(input, file);
}

/** An init that succeeds, with presigned PUTs for the original and thumbnail. */
/** A version-2 header (ADR-0024 § Self-describing objects): u32 BE length, envelope. */
function stubHeader(): string {
  const envelope = new TextEncoder().encode('age-encryption.org/v1\n-> stub\n');
  const header = new Uint8Array(4 + envelope.byteLength);
  new DataView(header.buffer).setUint32(0, envelope.byteLength, false);
  header.set(envelope, 4);
  return btoa(String.fromCharCode(...header));
}

function initOk() {
  return {
    ok: true as const,
    data: {
      attachment: makeAttachment(),
      originalHeader: stubHeader(),
      thumbnailHeader: stubHeader(),
    },
  };
}

// Filter inside waitFor: another file's row may render before this one.
const failedRow = (name: string) =>
  waitFor(() => {
    const row = screen
      .getAllByTestId('upload-failed-row')
      .find((r) => r.textContent?.includes(name));
    if (!row) throw new Error(`no failed row for ${name}`);
    return row;
  });

describe('UploadCta — failed upload row (AC-225)', () => {
  it('renders the German error message and a Erneut versuchen action on init failure', async () => {
    initMock.mockResolvedValue({
      ok: false,
      error: { code: 'SERVER_ERROR', message: 'Upload fehlgeschlagen.' },
      category: 'server_error',
      sessionExpired: false,
    });

    render(<UploadCta projectId="p-42" />);
    await pickFile();

    const row = await failedRow('photo.jpg');
    expect(row.textContent).toContain('Upload fehlgeschlagen');
    expect(within(row).getByRole('button', { name: 'Erneut versuchen' })).toBeInTheDocument();
  });

  it('falls back to the canonical German error on network rejection', async () => {
    initMock.mockRejectedValue(new Error('fetch failed'));

    render(<UploadCta projectId="p-42" />);
    await pickFile();

    expect((await failedRow('photo.jpg')).textContent).toContain('Änderung fehlgeschlagen');
  });
});

describe('UploadCta — each failed upload keeps its own row (AC-225)', () => {
  it('names every failed file; retry and dismiss act on their own row only', async () => {
    initMock.mockResolvedValue({
      ok: false,
      error: { code: 'SERVER_ERROR', message: 'Upload fehlgeschlagen.' },
      category: 'server_error',
      sessionExpired: false,
    });

    render(<UploadCta projectId="p-42" />);
    await pickFile('erstes.jpg');
    await pickFile('zweites.jpg');

    const first = await failedRow('erstes.jpg');
    const second = await failedRow('zweites.jpg');
    expect(first).not.toBe(second);
    expect(second.textContent).toContain('Upload fehlgeschlagen');
    await waitFor(() => expect(initMock).toHaveBeenCalledTimes(2));

    await userEvent.click(within(second).getByRole('button', { name: 'Erneut versuchen' }));
    await waitFor(() => expect(initMock).toHaveBeenCalledTimes(3));
    expect(initMock.mock.calls[2]![1].fileName).toBe('zweites.jpg');

    await userEvent.click(
      within(await failedRow('erstes.jpg')).getByRole('button', { name: 'Verwerfen' }),
    );
    await waitFor(() =>
      expect(screen.getAllByTestId('upload-failed-row').map((r) => r.textContent)).toEqual([
        expect.stringContaining('zweites.jpg'),
      ]),
    );
  });

  it('a retry that succeeds leaves the other failed row in place', async () => {
    const initFailed = {
      ok: false,
      error: { code: 'SERVER_ERROR', message: 'Upload fehlgeschlagen.' },
      category: 'server_error',
      sessionExpired: false,
    } as const;
    initMock
      .mockResolvedValueOnce(initFailed)
      .mockResolvedValueOnce(initFailed)
      .mockResolvedValueOnce(initOk());
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 200 }));
    completeMock.mockResolvedValue({ ok: true, data: makeAttachment() });

    try {
      render(<UploadCta projectId="p-42" />);
      await pickFile('erstes.jpg');
      await pickFile('zweites.jpg');
      await failedRow('erstes.jpg');

      await userEvent.click(
        within(await failedRow('zweites.jpg')).getByRole('button', { name: 'Erneut versuchen' }),
      );
      await waitFor(() => expect(completeMock).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(screen.getAllByTestId('upload-failed-row').map((r) => r.textContent)).toEqual([
          expect.stringContaining('erstes.jpg'),
        ]),
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('UploadCta — Erneut versuchen restarts init (AC-225)', () => {
  it('invokes initUpload again when the retry action is clicked', async () => {
    initMock.mockResolvedValue({
      ok: false,
      error: { code: 'SERVER_ERROR', message: 'Upload fehlgeschlagen.' },
      category: 'server_error',
      sessionExpired: false,
    });

    render(<UploadCta projectId="p-42" />);
    await pickFile();

    await waitFor(() => {
      expect(initMock).toHaveBeenCalledTimes(1);
    });

    await userEvent.click(
      within(await failedRow('photo.jpg')).getByRole('button', { name: 'Erneut versuchen' }),
    );

    await waitFor(() => {
      expect(initMock).toHaveBeenCalledTimes(2);
    });
  });

  it('retry succeeds when init recovers — the failed row is cleared', async () => {
    // First attempt fails, second attempt succeeds end-to-end, so every
    // network step of the happy path is stubbed.
    initMock
      .mockResolvedValueOnce({
        ok: false,
        error: { code: 'SERVER_ERROR', message: 'Upload fehlgeschlagen.' },
        category: 'server_error',
        sessionExpired: false,
      })
      .mockResolvedValueOnce(initOk());
    // Presigned PUTs — return a 200 so `putPresigned` reads `ok`.
    const fetchStub = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchStub as unknown as typeof globalThis.fetch;
    // Complete call — succeeds, which triggers `removePending` and drops
    // the failed row for good.
    completeMock.mockResolvedValue({ ok: true, data: makeAttachment() });

    try {
      render(<UploadCta projectId="p-42" />);
      await pickFile();
      const row = await failedRow('photo.jpg');

      await userEvent.click(within(row).getByRole('button', { name: 'Erneut versuchen' }));

      // `retryUpload` clears the failure as the retry starts, so its absence
      // alone proves nothing: wait until the upload completed and its
      // pending row is gone.
      await waitFor(() => {
        expect(completeMock).toHaveBeenCalledTimes(1);
        expect(useAttachmentStore.getState().pendingUploads).toEqual({});
      });
      expect(initMock).toHaveBeenCalledTimes(2);
      expect(screen.queryByTestId('upload-failed-row')).not.toBeInTheDocument();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('UploadCta — no silent retry (AC-225)', () => {
  it('does not auto-retry after a failure — only the manual action does', async () => {
    initMock.mockResolvedValue({
      ok: false,
      error: { code: 'SERVER_ERROR', message: 'Upload fehlgeschlagen.' },
      category: 'server_error',
      sessionExpired: false,
    });

    render(<UploadCta projectId="p-42" />);
    await pickFile();

    await failedRow('photo.jpg');

    // Give the microtask + effect queue time to run. A regression that
    // silently re-tries would raise the call count above 1 here.
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(initMock).toHaveBeenCalledTimes(1);
  });
});

describe('UploadCta — a refused file (AC-406)', () => {
  it('AC-406: names every refused file, also when another file of the same drop uploads', async () => {
    initMock.mockReturnValue(new Promise(() => {}));
    render(<UploadCta projectId="p-42" />);
    const file = (name: string, type: string) => new File([new Uint8Array([1])], name, { type });

    fireEvent.drop(screen.getByTestId('upload-drop-zone'), {
      dataTransfer: {
        files: [
          file('dach.heic', 'image/heic'),
          file('keller.heic', 'image/heic'),
          file('flur.jpg', 'image/jpeg'),
          file('notiz.txt', 'text/plain'),
          file('plan.pdf', 'application/pdf'),
        ],
      },
    });

    const banner = await screen.findByTestId('upload-validation-banner');
    for (const name of ['dach.heic', 'keller.heic', 'notiz.txt']) {
      expect(banner).toHaveTextContent(name);
    }
    expect(banner).not.toHaveTextContent('flur.jpg');
    await waitFor(() =>
      expect(initMock.mock.calls.map(([, input]) => input.fileName).sort()).toEqual([
        'flur.jpg',
        'plan.pdf',
      ]),
    );
  });
});

describe('UploadCta — closed-enum label dropdown (AC-446)', () => {
  it('renders a label selector populated with the document (non-photo) labels', async () => {
    // The dropdown belongs to the document block — photos are hardcoded
    // to `foto`, so `foto` is excluded from the picker. The remaining
    // options are the closed enum minus `foto`.
    render(<UploadCta projectId="p-42" />);
    await pickFile();

    const select = (await screen.findByTestId('upload-label-select')) as HTMLSelectElement;
    const optionValues = Array.from(select.options).map((o) => o.value);
    const expected = ATTACHMENT_LABELS.map((l) => l.value).filter((v) => v !== 'foto');
    expect(new Set(optionValues)).toEqual(new Set(expected));
  });

  it('does not expose a free-text input for the label', async () => {
    // A free-text input for labels would let the user persist a value
    // outside the closed catalog — the catalog is closed precisely to
    // prevent that (see domain/attachments.ts and the [C] catalogue).
    render(<UploadCta projectId="p-42" />);
    await pickFile();

    expect(screen.queryByTestId('upload-label-input')).not.toBeInTheDocument();
  });
});
