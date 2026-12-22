/**
 * BinaryList — synthetic-origin Service-Worker download path
 * (ADR-0024, spec ui/project-detail.md §8.15.5), `Auswahl als ZIP`
 * (AC-804), the list's load failure (AC-808), and the lazy placeholder
 * branches (`"Datei fehlt"` AC-436, `"Schlüssel nicht verfügbar"`
 * AC-244, generic AC-437).
 *
 * Under the e2e contract:
 *   - The `Herunterladen` action issues a fetch / anchor click against
 *     `/encrypted-storage/<projectId>/<attachmentId>.original`; the SW
 *     intercepts, calls `download-url`, fetches the ciphertext from
 *     B2, AES-256-GCM-decrypts, and serves plaintext via the Fetch
 *     response. Bytes never round-trip the application server.
 *   - `Auswahl als ZIP` hands the selection, of any size, to the
 *     store's `downloadZip` (pipeline: `attachmentZipDownload.test.ts`).
 *   - `<img onError>` analog for binaries: the SW returns a non-2xx
 *     Response on the download request; the row flips to the matching
 *     placeholder, the Herunterladen button is disabled, and the row
 *     is excluded from bulk-fetch selection.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ApiResult } from '@/api/client';
import type { Attachment } from '@/domain/types';
import { STRINGS } from '@/config/strings';
import { ATTACHMENT_CONFIG } from '@/config/attachmentConfig';

type ListResult = ApiResult<{ data: Attachment[] }>;

const listMock = vi.fn<(projectId: string) => Promise<ListResult>>();

vi.mock('@/api/client', async (importActual) => {
  const actual = (await importActual()) as Record<string, unknown>;
  return {
    ...actual,
    attachmentApi: {
      list: (...args: unknown[]) => listMock(...(args as Parameters<typeof listMock>)),
      // Under the SW-mediated path the BinaryList does not call
      // `downloadUrl` itself — the SW does on every Herunterladen
      // fetch. Stub it so the import-time mock is complete.
      downloadUrl: vi.fn(),
      bulkFetch: vi.fn(),
      initUpload: vi.fn(),
      completeUpload: vi.fn(),
      delete: vi.fn(),
    },
    authApi: {
      login: vi.fn(),
      logout: vi.fn(),
      me: vi.fn().mockResolvedValue({ ok: false }),
    },
  };
});

const { BinaryList } = await import('@/ui/detail/BinaryList');
const { useAuthStore } = await import('@/state/authStore');
const { useAttachmentStore } = await import('@/state/attachmentStore');

function makeBinary(overrides: Partial<Attachment>): Attachment {
  return {
    id: 'bin-1',
    projectId: 'p-42',
    status: 'ready',
    kind: 'binary',
    label: 'rechnung',
    fileName: 'rechnung.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 200_000,
    originalKey: 'proj/p-42/bin-1/o.pdf',
    thumbKey: null,
    hasThumbnail: false,
    hiddenAt: null,
    createdAt: '2026-04-20T10:00:00Z',
    createdBy: { id: 'u-w1', displayName: 'Anna Arbeiter' },
    ...overrides,
  };
}

function ok<T>(data: T): ApiResult<T> {
  return { ok: true, data };
}

beforeEach(() => {
  listMock.mockReset();

  useAttachmentStore.setState({ byProject: {}, loadErrorByProject: {}, pendingUploads: {} });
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

  // Default list: two ready binaries + one ready photo (excluded from
  // binary list) + one pending binary (excluded until ready).
  listMock.mockResolvedValue(
    ok({
      data: [
        makeBinary({
          id: 'bin-pdf',
          fileName: 'angebot.pdf',
          label: 'angebot',
          sizeBytes: 120_000,
          createdBy: { id: 'u-w1', displayName: 'Anna Arbeiter' },
        }),
        makeBinary({
          id: 'bin-docx',
          fileName: 'auftrag.docx',
          label: 'auftragsbestaetigung',
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          sizeBytes: 80_000,
          createdBy: { id: 'u-w2', displayName: 'Bernd Bauer' },
        }),
        makeBinary({
          id: 'ph-1',
          kind: 'photo',
          mimeType: 'image/jpeg',
          fileName: 'photo.jpg',
          label: 'foto',
          hasThumbnail: true,
          thumbKey: 'proj/p-42/ph-1/thumb.webp',
        }),
        makeBinary({ id: 'bin-pending', status: 'pending', fileName: 'pending.pdf' }),
      ],
    }),
  );
});

describe('BinaryList — Herunterladen routes through synthetic origin (AC-409, AC-417)', () => {
  it('renders one row per ready binary with filename / label / uploader / timestamp', async () => {
    render(<BinaryList projectId="p-42" bundleFileName="P-2026-042_Test-Projekt.zip" />);

    // Resolve rows by per-row testid rather than text-matching: pins
    // the row contract independent of German labels.
    const pdfRow = await screen.findByTestId('attachment-binary-row-bin-pdf');
    const docxRow = await screen.findByTestId('attachment-binary-row-bin-docx');
    expect(docxRow).toBeDefined();
    expect(pdfRow.textContent).toContain('angebot.pdf');
    expect(pdfRow.textContent?.toLowerCase()).toContain('angebot');
    expect(pdfRow.textContent).toContain('Anna Arbeiter');
    // Timestamp is rendered via the German date formatter — the year
    // alone is a stable proxy for "the createdAt cell rendered something".
    expect(pdfRow.textContent).toContain('2026');
    expect(within(pdfRow).getByTestId('attachment-download')).toBeInTheDocument();
  });

  it('excludes photo and pending rows from the binary list', async () => {
    render(<BinaryList projectId="p-42" bundleFileName="P-2026-042_Test-Projekt.zip" />);
    await screen.findByTestId('attachment-binary-row-bin-pdf');
    expect(screen.queryByTestId('attachment-binary-row-ph-1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('attachment-binary-row-bin-pending')).not.toBeInTheDocument();
  });

  it('Herunterladen issues a request against /encrypted-storage/<projectId>/<attachmentId>.original', async () => {
    // The single-file download path goes through the synthetic origin
    // (ui/project-detail.md §8.15.5). The component issues a fetch
    // against the synthetic URL; the SW intercepts the request, calls
    // download-url, decrypts the ciphertext, and returns plaintext
    // bytes through the Fetch response. On 200 the component wraps
    // the response in a Blob URL and triggers an `<a download>` —
    // the test checks both: the synthetic URL was fetched, and an
    // anchor was appended afterwards (the click drives the browser
    // download dialog).
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]).slice()));

    const appendedAnchors: HTMLAnchorElement[] = [];
    const originalAppendChild = document.body.appendChild.bind(document.body);
    const appendChildSpy = vi.fn((node: Node) => {
      if (node instanceof HTMLAnchorElement) {
        appendedAnchors.push(node);
        // No-op the click — jsdom would otherwise navigate the test
        // window to a Blob URL it cannot resolve.
        (node as HTMLAnchorElement & { click: () => void }).click = vi.fn();
      }
      return originalAppendChild(node) as Node;
    });
    document.body.appendChild = appendChildSpy as unknown as typeof document.body.appendChild;

    try {
      render(<BinaryList projectId="p-42" bundleFileName="P-2026-042_Test-Projekt.zip" />);
      const pdfRow = await screen.findByTestId('attachment-binary-row-bin-pdf');
      await userEvent.click(within(pdfRow).getByTestId('attachment-download'));

      // Synthetic URL fetched — the SW seam (in production) intercepts
      // here; in jsdom the spy's resolved Response stands in for the
      // SW's plaintext output.
      await waitFor(() => {
        expect(fetchSpy).toHaveBeenCalled();
      });
      const calledUrls = fetchSpy.mock.calls.map(([input]) =>
        typeof input === 'string' ? input : ((input as Request).url ?? String(input)),
      );
      expect(calledUrls.some((u) => u.endsWith('/encrypted-storage/p-42/bin-pdf.original'))).toBe(
        true,
      );

      // Anchor appended with the Blob URL + download attribute set to
      // the file's name — the user-gesture continuation that triggers
      // the browser save dialog.
      await waitFor(() => {
        expect(appendedAnchors.length).toBeGreaterThan(0);
      });
      const anchor = appendedAnchors[0];
      expect(anchor.download).toBe('angebot.pdf');
      expect(anchor.href.startsWith('blob:')).toBe(true);
    } finally {
      fetchSpy.mockRestore();
      document.body.appendChild = originalAppendChild;
    }
  });
});

describe('BinaryList — Auswahl als ZIP downloads the selection (AC-804)', () => {
  it('shows Auswahl als ZIP only once at least one row is selected', async () => {
    render(<BinaryList projectId="p-42" bundleFileName="P-2026-042_Test-Projekt.zip" />);
    const pdfRow = await screen.findByTestId('attachment-binary-row-bin-pdf');

    expect(screen.queryByTestId('binary-bulk-download')).not.toBeInTheDocument();

    await userEvent.click(within(pdfRow).getByRole('checkbox'));

    expect(await screen.findByTestId('binary-bulk-download')).toBeInTheDocument();
  });

  it('downloads a selection above the bulk-download caps as one ZIP, unblocked', async () => {
    const count = ATTACHMENT_CONFIG.bulkDownloadMaxFiles + 5;
    const many = Array.from({ length: count }, (_, i) =>
      makeBinary({ id: `bin-${i}`, fileName: `file-${i}.pdf`, sizeBytes: 1_000_000 }),
    );
    listMock.mockResolvedValue(ok({ data: many }));
    const downloadZipStub = vi.fn().mockResolvedValue(undefined);
    useAttachmentStore.setState({
      downloadZip: downloadZipStub as unknown as ReturnType<
        typeof useAttachmentStore.getState
      >['downloadZip'],
    });

    render(<BinaryList projectId="p-42" bundleFileName="P-2026-042_Test-Projekt.zip" />);
    await screen.findByTestId('attachment-binary-row-bin-0');
    await userEvent.click(screen.getByTestId('binary-select-all'));
    await userEvent.click(screen.getByTestId('binary-bulk-download'));

    await waitFor(() => expect(downloadZipStub).toHaveBeenCalledTimes(1));
    const [projectId, ids, fileName] = downloadZipStub.mock.calls[0]!;
    expect(projectId).toBe('p-42');
    expect(new Set(ids)).toEqual(new Set(many.map((b) => b.id)));
    expect(fileName).toBe('P-2026-042_Test-Projekt.zip');
  });
});

/** The SW's storage-404 answer: the code rides on the response header (signal contract, `src/sw/decryptHandler.ts`). */
function objectAbsentResponse(): Response {
  return new Response(JSON.stringify({ code: 'OBJECT_ABSENT' }), {
    status: 404,
    headers: { 'content-type': 'application/json', 'data-sw-error-code': 'OBJECT_ABSENT' },
  });
}

describe('BinaryList — "Datei fehlt" on download 404 (AC-436 binary side)', () => {
  it('flips the row to "Datei fehlt" and disables the download when the SW signals object-absent', async () => {
    // Lazy detection: the list endpoint
    // does not probe storage. The UI learns bytes are missing when the
    // user clicks Herunterladen and the SW's ciphertext fetch resolves
    // to a non-2xx Response (storage 404). The component flags the row
    // and disables the action.
    //
    // Mock global fetch with the SW's translated storage-404 response.
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(objectAbsentResponse());

    try {
      render(<BinaryList projectId="p-42" bundleFileName="P-2026-042_Test-Projekt.zip" />);

      const pdfRow = await screen.findByTestId('attachment-binary-row-bin-pdf');
      await userEvent.click(within(pdfRow).getByTestId('attachment-download'));

      await waitFor(() => {
        expect(within(pdfRow).getByText(/datei fehlt/i)).toBeInTheDocument();
      });

      expect(within(pdfRow).getByTestId('attachment-download')).toBeDisabled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('excludes a "Datei fehlt" row from bulk-fetch selection', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(objectAbsentResponse());

    try {
      render(<BinaryList projectId="p-42" bundleFileName="P-2026-042_Test-Projekt.zip" />);

      const pdfRow = await screen.findByTestId('attachment-binary-row-bin-pdf');
      await userEvent.click(within(pdfRow).getByTestId('attachment-download'));

      await waitFor(() => {
        expect(within(pdfRow).getByText(/datei fehlt/i)).toBeInTheDocument();
      });

      const checkbox = within(pdfRow).queryByRole('checkbox');
      if (checkbox) expect(checkbox).toBeDisabled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('BinaryList — download failure without an SW code (AC-437)', () => {
  it('shows "Datei konnte nicht geladen werden", not "Datei fehlt", and keeps download + delete enabled', async () => {
    // The page is not controlled by the SW: the request reaches the
    // server, which answers an uncoded 404 ROUTE_NOT_FOUND. Nothing is
    // known about the bytes — a second click re-fetches.
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () =>
        Response.json({ code: 'ROUTE_NOT_FOUND', message: 'not found' }, { status: 404 }),
      );

    try {
      render(<BinaryList projectId="p-42" bundleFileName="P-2026-042_Test-Projekt.zip" />);

      const pdfRow = await screen.findByTestId('attachment-binary-row-bin-pdf');
      await userEvent.click(within(pdfRow).getByTestId('attachment-download'));

      await waitFor(() => {
        expect(within(pdfRow).getByText('Datei konnte nicht geladen werden')).toBeInTheDocument();
      });
      expect(within(pdfRow).queryByText(/datei fehlt/i)).not.toBeInTheDocument();
      expect(within(pdfRow).getByTestId('attachment-delete')).toBeInTheDocument();

      const download = within(pdfRow).getByTestId('attachment-download');
      expect(download).toBeEnabled();
      await userEvent.click(download);
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('renders the generic state on a transport drop', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new TypeError('Failed to fetch'));

    try {
      render(<BinaryList projectId="p-42" bundleFileName="P-2026-042_Test-Projekt.zip" />);

      const pdfRow = await screen.findByTestId('attachment-binary-row-bin-pdf');
      await userEvent.click(within(pdfRow).getByTestId('attachment-download'));

      await waitFor(() => {
        expect(within(pdfRow).getByText('Datei konnte nicht geladen werden')).toBeInTheDocument();
      });
      expect(within(pdfRow).queryByText(/datei fehlt/i)).not.toBeInTheDocument();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('drops the badge once a retry succeeds', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        Response.json({ code: 'ROUTE_NOT_FOUND', message: 'not found' }, { status: 404 }),
      )
      .mockResolvedValueOnce(new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]).slice()));
    // No-op the anchor click — jsdom cannot navigate to a Blob URL.
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    try {
      render(<BinaryList projectId="p-42" bundleFileName="P-2026-042_Test-Projekt.zip" />);

      const pdfRow = await screen.findByTestId('attachment-binary-row-bin-pdf');
      const download = within(pdfRow).getByTestId('attachment-download');
      await userEvent.click(download);
      await within(pdfRow).findByText('Datei konnte nicht geladen werden');

      await userEvent.click(download);
      await waitFor(() => {
        expect(
          within(pdfRow).queryByText('Datei konnte nicht geladen werden'),
        ).not.toBeInTheDocument();
      });
      expect(clickSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
      clickSpy.mockRestore();
    }
  });
});

describe('BinaryList — Schlüssel nicht verfügbar render (AC-244)', () => {
  it('flips the row to "Schlüssel nicht verfügbar" when the SW signals envelope-unwrap failure', async () => {
    // Per AC-244: an envelope unwrap
    // failure on the SW's download-url call (e.g. partial key rotation,
    // recipient drift) surfaces a distinct German placeholder from
    // AC-436. The SW returns a 422 Response carrying the code in its
    // header. The German label is locked at the component layer.
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 'DEK_UNWRAP_FAILED' }), {
        status: 422,
        headers: { 'content-type': 'application/json', 'data-sw-error-code': 'DEK_UNWRAP_FAILED' },
      }),
    );

    try {
      render(<BinaryList projectId="p-42" bundleFileName="P-2026-042_Test-Projekt.zip" />);

      const pdfRow = await screen.findByTestId('attachment-binary-row-bin-pdf');
      await userEvent.click(within(pdfRow).getByTestId('attachment-download'));

      await waitFor(() => {
        expect(within(pdfRow).getByText(/schlüssel nicht verfügbar/i)).toBeInTheDocument();
      });

      // Download disabled and the row excluded from bulk-fetch
      // selection — same exclusion rule as AC-436 with a different
      // remediation prompt.
      expect(within(pdfRow).getByTestId('attachment-download')).toBeDisabled();
      const checkbox = within(pdfRow).queryByRole('checkbox');
      if (checkbox) expect(checkbox).toBeDisabled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('BinaryList — PDF preview (AC-416)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('AC-416: shows the content of the chosen document, released on closing', async () => {
    const content = new Response('plan', { headers: { 'content-type': 'application/pdf' } });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) =>
      input === '/encrypted-storage/p-42/bin-pdf.original'
        ? content
        : Response.json({}, { status: 404 }),
    );
    const create = vi.fn((_blob: Blob) => 'blob:preview');
    const revoke = vi.fn();
    vi.stubGlobal(
      'URL',
      class extends URL {
        static override createObjectURL = create;
        static override revokeObjectURL = revoke;
      },
    );
    render(<BinaryList projectId="p-42" bundleFileName="P-2026-042_Test-Projekt.zip" />);

    await userEvent.click(await screen.findByTestId('attachment-view-bin-pdf'));

    const preview = await screen.findByTestId('pdf-preview');
    expect(preview.querySelector('iframe')).toHaveAttribute('src', 'blob:preview');
    expect(create.mock.calls[0][0]).toMatchObject({ size: 4, type: 'application/pdf' });
    await userEvent.click(screen.getByTestId('pdf-preview-close'));
    expect(screen.queryByTestId('pdf-preview')).not.toBeInTheDocument();
    expect(revoke).toHaveBeenCalledWith('blob:preview');
  });
});

describe('BinaryList — the PDF preview cannot be loaded', () => {
  it.each([
    ['AC-436', 'OBJECT_ABSENT', 'Datei fehlt'],
    ['AC-244', 'DEK_UNWRAP_FAILED', 'Schlüssel nicht verfügbar'],
    ['AC-437', undefined, 'Datei konnte nicht geladen werden'],
  ])('%s: the row says so and no preview opens', async (_ac, code, label) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({}, { status: 502, headers: code ? { 'data-sw-error-code': code } : {} }),
    );
    render(<BinaryList projectId="p-42" bundleFileName="P-2026-042_Test-Projekt.zip" />);

    await userEvent.click(await screen.findByTestId('attachment-view-bin-pdf'));

    await waitFor(() =>
      expect(screen.getByTestId('attachment-binary-row-bin-pdf')).toHaveTextContent(label),
    );
    expect(screen.queryByTestId('pdf-preview')).not.toBeInTheDocument();
  });
});

describe('BinaryList — list load failure (AC-808)', () => {
  it('shows a German error and Erneut versuchen in place of the list, which reloads it', async () => {
    listMock.mockResolvedValueOnce({
      ok: false,
      error: { code: 'SERVER_ERROR', message: 'Ein interner Fehler ist aufgetreten.' },
      category: 'server_error',
      sessionExpired: false,
    });

    render(<BinaryList projectId="p-42" bundleFileName="P-2026-042_Test-Projekt.zip" />);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Ein interner Fehler ist aufgetreten.');
    expect(screen.queryByText(STRINGS.ui.noResults)).not.toBeInTheDocument();

    await userEvent.click(within(alert).getByRole('button', { name: 'Erneut versuchen' }));

    expect(await screen.findByTestId('attachment-binary-row-bin-pdf')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
