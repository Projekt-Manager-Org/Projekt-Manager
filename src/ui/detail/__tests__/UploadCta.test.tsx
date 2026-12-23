/**
 * UploadCta with the real attachment store: what a pick or a drop sends to the
 * server (AC-397), the files it refuses (AC-831), and uploads that fail (AC-832).
 * The API, object storage and the browser's image decoding and encoding are stubbed.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ApiResult, AttachmentInitResponse } from '@/api/client';
import type { AttachmentLabel } from '@/domain/types';
import { ATTACHMENT_CONFIG } from '@/config/attachmentConfig';

type InitInput = {
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  label: AttachmentLabel;
  hasThumbnail: boolean;
};

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const CAP = ATTACHMENT_CONFIG.perFileCapBytes;

const listMock = vi.fn();
const initMock =
  vi.fn<(projectId: string, input: InitInput) => Promise<ApiResult<AttachmentInitResponse>>>();
const signMock = vi.fn();
const completeMock = vi.fn();
const encodeMock = vi.fn<(file: Blob) => Promise<Blob>>();
const putMock = vi.fn<typeof fetch>();

vi.mock('@/api/client', async (importActual) => ({
  ...((await importActual()) as Record<string, unknown>),
  attachmentApi: {
    list: (...args: unknown[]) => listMock(...args),
    initUpload: (...args: Parameters<typeof initMock>) => initMock(...args),
    signUpload: (...args: unknown[]) => signMock(...args),
    completeUpload: (...args: unknown[]) => completeMock(...args),
  },
}));
vi.mock('@uploadcare/image-shrink', () => ({ shrinkFile: (file: Blob) => encodeMock(file) }));

const { UploadCta } = await import('@/ui/detail/UploadCta');
const { useAttachmentStore } = await import('@/state/attachmentStore');

/** A version-2 header (ADR-0024 § Self-describing objects): u32 BE length, envelope. */
function stubHeader(): string {
  const envelope = 'age-encryption.org/v1\n-> stub\n';
  return btoa(String.fromCharCode(0, 0, 0, envelope.length) + envelope);
}

const put = (name: string) => ({
  url: `https://storage/${name}`,
  headers: {},
  expiresAt: '2026-04-20T10:05:00Z',
});

const refused = (message: string) => ({
  ok: false as const,
  error: { code: 'SERVER_ERROR', message },
  category: 'server_error' as const,
  sessionExpired: false,
});

const file = (name: string, type: string, size = 3) =>
  new File([new Uint8Array(size)], name, { type });

const encodedTo = (type: string, size: number) => async () =>
  new Blob([new Uint8Array(size)], { type });

/** jsdom neither decodes nor encodes images: every photo is 4032 x 3024. */
function stubImages(): void {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage: () => {},
  } as unknown as null);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((done, type) =>
    done(new Blob([new Uint8Array(2)], { type })),
  );
  vi.stubGlobal(
    'Image',
    class {
      onload: (() => void) | null = null;
      naturalWidth = 4032;
      naturalHeight = 3024;
      set src(_url: string) {
        queueMicrotask(() => this.onload?.());
      }
    },
  );
  vi.stubGlobal(
    'URL',
    class extends URL {
      static override createObjectURL = () => 'blob:photo';
      static override revokeObjectURL = () => {};
    },
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('fetch', putMock);
  stubImages();
  useAttachmentStore.setState({ byProject: {}, pendingUploads: {} });

  encodeMock.mockImplementation(encodedTo('image/jpeg', 512));
  listMock.mockResolvedValue({ ok: true, data: { data: [] } });
  initMock.mockImplementation(async (_projectId, input) => ({
    ok: true,
    data: {
      attachment: { id: `id-of-${input.fileName}` },
      originalHeader: stubHeader(),
      thumbnailHeader: stubHeader(),
    } as AttachmentInitResponse,
  }));
  signMock.mockImplementation(async (_projectId, _id, input: { thumbContentMd5?: string }) => ({
    ok: true,
    data: {
      originalUpload: put('original'),
      ...(input.thumbContentMd5 ? { thumbnailUpload: put('thumbnail') } : {}),
    },
  }));
  putMock.mockImplementation(async () => new Response(null, { status: 200 }));
  completeMock.mockResolvedValue({ ok: true, data: {} });
});

// An upload outlives its test unless stopped: a later test's mocks would
// count its calls (#853).
afterEach(() => {
  const { pendingUploads, cancelUpload } = useAttachmentStore.getState();
  Object.keys(pendingUploads).forEach(cancelUpload);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const pick = (kind: 'photo' | 'binary', ...files: File[]) =>
  fireEvent.change(screen.getByTestId(`attachment-${kind}-input`), { target: { files } });
const drop = (...files: File[]) =>
  fireEvent.drop(screen.getByTestId('upload-drop-zone'), { dataTransfer: { files } });

/** What the server was told about each completed upload, by file name. */
async function uploaded(count: number): Promise<Record<string, unknown>> {
  await waitFor(() => expect(completeMock).toHaveBeenCalledTimes(count));
  const completed = new Set(completeMock.mock.calls.map(([, id]) => id));
  return Object.fromEntries(
    initMock.mock.calls
      .filter(([, input]) => completed.has(`id-of-${input.fileName}`))
      .map(([, { fileName, label, mimeType, sizeBytes }]) => [
        fileName,
        { label, mimeType, sizeBytes },
      ]),
  );
}

describe('UploadCta — uploads', () => {
  it('AC-397: uploads every picked photo as Foto, described as it was re-encoded', async () => {
    render(<UploadCta projectId="p-42" />);

    pick(
      'photo',
      // Over the cap as picked: only the re-encoded size counts (#1175).
      file('IMG_0012.JPG', 'image/jpeg', CAP + 1),
      file('keller.png', 'image/png'),
      file('flur.webp', 'image/webp'),
    );

    const asUploaded = { label: 'foto', mimeType: 'image/jpeg', sizeBytes: 512 };
    expect(await uploaded(3)).toEqual({
      'IMG_0012.JPG': asUploaded,
      'keller.png': asUploaded,
      'flur.webp': asUploaded,
    });
  });

  it('#1167: names the type a photo was re-encoded to', async () => {
    encodeMock.mockImplementation(encodedTo('image/png', 512));
    render(<UploadCta projectId="p-42" />);

    pick('photo', file('logo.webp', 'image/webp'));

    expect(await uploaded(1)).toMatchObject({ 'logo.webp': { mimeType: 'image/png' } });
  });

  it('AC-397: uploads a picked document under the chosen label', async () => {
    render(<UploadCta projectId="p-42" />);

    await userEvent.selectOptions(screen.getByLabelText('Beschriftung'), 'Aufmaß');
    pick('binary', file('Aufmaß Küche.pdf', 'application/pdf'));

    expect(await uploaded(1)).toEqual({
      'Aufmaß Küche.pdf': { label: 'aufmass', mimeType: 'application/pdf', sizeBytes: 3 },
    });
  });

  it('AC-397: uploads every dropped file, documents under the chosen label, photos as Foto', async () => {
    render(<UploadCta projectId="p-42" />);

    await userEvent.selectOptions(screen.getByLabelText('Beschriftung'), 'Angebot');
    drop(
      file('IMG_0012.JPG', 'image/jpeg'),
      file('angebot.pdf', 'application/pdf'),
      file('angebot.docx', DOCX),
      file('keller.jpg', 'image/jpeg'),
    );

    const photo = { label: 'foto', mimeType: 'image/jpeg', sizeBytes: 512 };
    expect(await uploaded(4)).toEqual({
      'IMG_0012.JPG': photo,
      'angebot.pdf': { label: 'angebot', mimeType: 'application/pdf', sizeBytes: 3 },
      'angebot.docx': { label: 'angebot', mimeType: DOCX, sizeBytes: 3 },
      'keller.jpg': photo,
    });
  });
});

describe('UploadCta — refused files', () => {
  it.each([
    [
      'a document over the cap',
      () => pick('binary', file('plan.pdf', 'application/pdf', CAP + 1)),
      ['plan.pdf', 'Datei zu groß'],
    ],
    [
      'a photo over the cap after re-encoding',
      () => {
        encodeMock.mockImplementation(encodedTo('image/jpeg', CAP + 1));
        pick('photo', file('dach.jpg', 'image/jpeg'));
      },
      ['dach.jpg', 'Datei zu groß'],
    ],
    [
      'a picked file of another type',
      () => pick('binary', file('notiz.txt', 'text/plain')),
      ['notiz.txt', 'Dateityp nicht unterstützt'],
    ],
    [
      'dropped files of another type',
      () => drop(file('dach.heic', 'image/heic'), file('notiz.txt', 'text/plain')),
      ['dach.heic', 'notiz.txt', 'Dateityp nicht unterstützt'],
    ],
  ])('AC-831: uploads nothing of %s and names it with the reason', async (_case, act, texts) => {
    render(<UploadCta projectId="p-42" />);

    act();

    const alert = await screen.findByRole('alert');
    for (const text of texts) expect(alert).toHaveTextContent(text);
    expect(initMock).not.toHaveBeenCalled();
    expect(putMock).not.toHaveBeenCalled();
  });

  it('AC-831: names the refused files of a drop whose other files upload', async () => {
    render(<UploadCta projectId="p-42" />);

    drop(
      file('dach.heic', 'image/heic'),
      file('flur.jpg', 'image/jpeg'),
      file('notiz.txt', 'text/plain'),
      file('plan.pdf', 'application/pdf'),
    );

    expect(Object.keys(await uploaded(2)).sort()).toEqual(['flur.jpg', 'plan.pdf']);
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('dach.heic');
    expect(alert).toHaveTextContent('notiz.txt');
    expect(alert).not.toHaveTextContent('flur.jpg');
    expect(alert).not.toHaveTextContent('plan.pdf');
  });
});

describe('UploadCta — failed uploads', () => {
  const failedRows = () => screen.queryAllByTestId('upload-failed-row');
  const failedRow = (name: string) =>
    waitFor(() => {
      const row = failedRows().find((r) => r.textContent?.includes(name));
      if (!row) throw new Error(`no failed row for ${name}`);
      return row;
    });
  const unreachable = async (): Promise<never> => {
    throw new TypeError('Failed to fetch');
  };

  it.each([
    [
      'the photo cannot be processed',
      () => encodeMock.mockRejectedValueOnce(new Error('out of memory')),
      'Bildbearbeitung fehlgeschlagen',
    ],
    [
      'the server refuses to start it',
      () => initMock.mockResolvedValueOnce(refused('Ein interner Fehler ist aufgetreten.')),
      'Ein interner Fehler ist aufgetreten',
    ],
    [
      'the server cannot be reached',
      () => initMock.mockImplementationOnce(unreachable),
      'Änderung fehlgeschlagen',
    ],
    [
      'the server refuses to sign it',
      () => signMock.mockResolvedValueOnce(refused('Ein interner Fehler ist aufgetreten.')),
      'Ein interner Fehler ist aufgetreten',
    ],
    [
      'the storage refuses the photo',
      () => putMock.mockResolvedValueOnce(new Response(null, { status: 503 })),
      'Übertragung fehlgeschlagen',
    ],
    [
      'the storage cannot be reached',
      () => putMock.mockImplementationOnce(unreachable),
      'Netzwerkfehler',
    ],
    [
      'the server does not complete it',
      () =>
        completeMock.mockResolvedValueOnce(refused('Datei wurde nicht vollständig übertragen.')),
      'nicht vollständig übertragen',
    ],
  ])(
    'AC-832: when %s, says so beside the file, which can be started again whole',
    async (_case, fail, message) => {
      fail();
      render(<UploadCta projectId="p-42" />);
      pick('photo', file('dach.jpg', 'image/jpeg'));

      const row = await failedRow('dach.jpg');
      expect(row).toHaveTextContent(message);

      putMock.mockClear();
      completeMock.mockClear();
      await userEvent.click(within(row).getByRole('button', { name: 'Erneut versuchen' }));

      expect(Object.keys(await uploaded(1))).toEqual(['dach.jpg']);
      // A photo without its thumbnail cannot be opened.
      const urls = putMock.mock.calls.map(([url]) => url);
      expect(urls).toEqual(expect.arrayContaining([put('original').url, put('thumbnail').url]));
      await waitFor(() => expect(failedRows()).toEqual([]));
    },
  );

  it('AC-832: a failed file stays until it is dismissed or its own new upload succeeds', async () => {
    const failing = new Set(['dach.jpg', 'keller.jpg', 'flur.jpg']);
    const succeed = initMock.getMockImplementation()!;
    initMock.mockImplementation(async (projectId, input) =>
      failing.has(input.fileName) ? refused('Fehler.') : succeed(projectId, input),
    );
    render(<UploadCta projectId="p-42" />);
    pick('photo', ...[...failing].map((name) => file(name, 'image/jpeg')));
    const names = () =>
      ['dach.jpg', 'keller.jpg', 'flur.jpg'].filter((name) =>
        failedRows().some((row) => row.textContent?.includes(name)),
      );
    await waitFor(() => expect(names()).toEqual(['dach.jpg', 'keller.jpg', 'flur.jpg']));

    failing.delete('keller.jpg');
    await userEvent.click(
      within(await failedRow('keller.jpg')).getByRole('button', { name: 'Erneut versuchen' }),
    );
    expect(Object.keys(await uploaded(1))).toEqual(['keller.jpg']);
    await waitFor(() => expect(names()).toEqual(['dach.jpg', 'flur.jpg']));
    // Nor does it stay listed as still uploading.
    await waitFor(() => expect(screen.queryByText(/keller\.jpg/)).not.toBeInTheDocument());

    await userEvent.click(
      within(await failedRow('dach.jpg')).getByRole('button', { name: 'Verwerfen' }),
    );
    expect(names()).toEqual(['flur.jpg']);
  });
});
