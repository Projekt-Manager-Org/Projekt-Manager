/**
 * UploadCta and the upload bar with the real attachment store: what a pick or a
 * drop sends to the server (AC-397), the files it refuses (AC-831), uploads that
 * fail (AC-832), hang (AC-917) or take long (#1552), and the files that never
 * arrived (AC-875, AC-876; a reload: `e2e/attachment-upload.spec.ts`).
 * The bar on other views, and a lost connection (AC-968):
 * `src/ui/layout/__tests__/UploadBar.test.tsx`.
 * The API, object storage and the browser's image and video decoding and encoding are stubbed.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ApiResult, AttachmentInitResponse, AuthUser } from '@/api/client';
import type { AttachmentLabel } from '@/domain/types';
import type { EncodeVideoThumbnail, ShrinkVideo } from '@/domain/videoPipeline';
import { ATTACHMENT_CONFIG } from '@/config/attachmentConfig';
import { deferred } from '@/test/dialogInFlight';
import { stubStorage, type StoragePut } from '@/test/stubbedStorage';

type InitInput = {
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  label: AttachmentLabel;
  hasThumbnail: boolean;
};

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const CAP = ATTACHMENT_CONFIG.perFileCapBytes;
const VIDEO_CAP = ATTACHMENT_CONFIG.videoCapBytes;

const listMock = vi.fn();
const initMock =
  vi.fn<(projectId: string, input: InitInput) => Promise<ApiResult<AttachmentInitResponse>>>();
const signMock = vi.fn();
const completeMock = vi.fn();
const encodeMock = vi.fn<(file: Blob) => Promise<Blob>>();
const shrinkVideoMock = vi.fn<ShrinkVideo>();
const encodeVideoThumbnailMock = vi.fn<EncodeVideoThumbnail>();
const putMock = vi.fn<StoragePut>();
const sessionMock = vi.fn();

vi.mock('@/api/client', async (importActual) => ({
  ...((await importActual()) as Record<string, unknown>),
  attachmentApi: {
    list: (...args: unknown[]) => listMock(...args),
    initUpload: (...args: Parameters<typeof initMock>) => initMock(...args),
    signUpload: (...args: unknown[]) => signMock(...args),
    completeUpload: (...args: unknown[]) => completeMock(...args),
  },
  authApi: { me: () => sessionMock() },
}));
vi.mock('@uploadcare/image-shrink', () => ({ shrinkFile: (file: Blob) => encodeMock(file) }));

vi.mock('@/domain/videoProcessing', () => ({
  shrinkVideo: (...args: Parameters<ShrinkVideo>) => shrinkVideoMock(...args),
  encodeVideoThumbnail: (...args: Parameters<EncodeVideoThumbnail>) =>
    encodeVideoThumbnailMock(...args),
}));

const { UploadCta } = await import('@/ui/detail/UploadCta');
const { UploadBar } = await import('@/ui/layout/UploadBar');
const { useAttachmentStore } = await import('@/state/attachmentStore');
const { useAuthStore } = await import('@/state/authStore');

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

const refused = (message: string, code = 'SERVER_ERROR') => ({
  ok: false as const,
  error: { code, message },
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

function signIn(id: string): void {
  useAuthStore.setState({ authUser: { id } as AuthUser });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  stubStorage(putMock);
  stubImages();
  useAttachmentStore.setState({ byProject: {}, pendingUploads: {} });
  window.localStorage.clear();
  signIn('u-1');

  encodeMock.mockImplementation(encodedTo('image/jpeg', 512));
  shrinkVideoMock.mockImplementation(encodedTo('video/mp4', CAP + 1));
  encodeVideoThumbnailMock.mockImplementation(encodedTo('image/webp', 256));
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
  sessionMock.mockResolvedValue({
    ok: true,
    data: { user: { id: 'u-1', username: 'u', displayName: 'U' } },
  });
});

// An upload outlives its test unless stopped: a later test's mocks would
// count its calls (#853).
afterEach(async () => {
  const { pendingUploads, cancelUpload } = useAttachmentStore.getState();
  Object.keys(pendingUploads).forEach(cancelUpload);
  // All uploads share one wait for the connection; the next test must not join it.
  if (vi.isFakeTimers()) await act(() => vi.advanceTimersByTimeAsync(10_000));
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const renderUploads = (projectId = 'p-42') =>
  render(
    <>
      <UploadBar />
      <UploadCta projectId={projectId} />
    </>,
  );
const pick = (kind: 'photo' | 'binary', ...files: File[]) =>
  fireEvent.change(screen.getByTestId(`attachment-${kind}-input`), { target: { files } });
const drop = (...files: File[]) =>
  fireEvent.drop(screen.getByTestId('upload-drop-zone'), { dataTransfer: { files } });

/** Lets the pauses between the attempts of an upload pass until this is so. */
async function untilAfterPauses(isSo: () => boolean): Promise<void> {
  for (let second = 0; second < 300 && !isSo(); second += 1)
    await act(() => vi.advanceTimersByTimeAsync(1_000));
}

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
    renderUploads();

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
    renderUploads();

    pick('photo', file('logo.webp', 'image/webp'));

    expect(await uploaded(1)).toMatchObject({ 'logo.webp': { mimeType: 'image/png' } });
  });

  it('AC-397: uploads a picked document under the chosen label', async () => {
    renderUploads();

    await userEvent.selectOptions(screen.getByLabelText('Beschriftung'), 'Aufmaß');
    pick('binary', file('Aufmaß Küche.pdf', 'application/pdf'));

    expect(await uploaded(1)).toEqual({
      'Aufmaß Küche.pdf': { label: 'aufmass', mimeType: 'application/pdf', sizeBytes: 3 },
    });
  });

  it('AC-397: uploads every dropped file, documents under the chosen label, photos as Foto', async () => {
    renderUploads();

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

describe('UploadCta — videos', () => {
  const video = (size: number) => file('clip.mp4', 'video/mp4', size);

  it.each([
    [
      'picked with the photos',
      // As the browser does, applies the input's `accept`.
      (...files: File[]) => userEvent.upload(screen.getByTestId('attachment-photo-input'), files),
    ],
    ['dropped', async (...files: File[]) => void drop(...files)],
  ])(
    'AC-397: uploads a video %s as Sonstiges, as it was shrunk, with a thumbnail',
    async (_case, add) => {
      renderUploads();
      // The label chosen for documents is not the video's.
      await userEvent.selectOptions(screen.getByLabelText('Beschriftung'), 'Angebot');

      await add(video(VIDEO_CAP + 1), file('dach.jpg', 'image/jpeg'));

      expect(await uploaded(2)).toEqual({
        'clip.mp4': { label: 'sonstiges', mimeType: 'video/mp4', sizeBytes: CAP + 1 },
        'dach.jpg': { label: 'foto', mimeType: 'image/jpeg', sizeBytes: 512 },
      });
      const sent = initMock.mock.calls.find(([, input]) => input.fileName === 'clip.mp4')![1];
      expect(sent.hasThumbnail).toBe(true);
    },
  );

  it('AC-920: uploads a video as picked when it cannot be shrunk', async () => {
    shrinkVideoMock.mockRejectedValue(new Error('no encoder'));
    renderUploads();

    pick('photo', video(VIDEO_CAP));

    expect(await uploaded(1)).toMatchObject({ 'clip.mp4': { sizeBytes: VIDEO_CAP } });
  });

  // What cannot be decoded has no picture for a thumbnail either.
  it.each([
    [
      'cannot be decoded',
      () => encodeVideoThumbnailMock.mockRejectedValue(new Error('no decoder')),
    ],
    ['gives no thumbnail', () => encodeVideoThumbnailMock.mockResolvedValue(null)],
  ])('AC-920: uploads a video as picked, without a thumbnail, when it %s', async (_case, stub) => {
    shrinkVideoMock.mockRejectedValue(new Error('no decoder'));
    stub();
    renderUploads();

    pick('photo', video(1_000));

    expect(await uploaded(1)).toMatchObject({ 'clip.mp4': { sizeBytes: 1_000 } });
    expect(initMock.mock.calls[0]![1].hasThumbnail).toBe(false);
  });

  it('AC-920: aborts a thumbnail that never loads, and uploads the video without it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    shrinkVideoMock.mockRejectedValue(new Error('no decoder'));
    let thumbnailSignal: AbortSignal | undefined;
    encodeVideoThumbnailMock.mockImplementation((_file, signal) => {
      thumbnailSignal = signal;
      return new Promise<Blob | null>(() => {});
    });
    renderUploads();

    pick('photo', video(1_000));
    await vi.advanceTimersByTimeAsync(20_000);

    expect(await uploaded(1)).toMatchObject({ 'clip.mp4': { sizeBytes: 1_000 } });
    expect(initMock.mock.calls[0]![1].hasThumbnail).toBe(false);
    expect(thumbnailSignal?.aborted).toBe(true);
  });

  it('AC-397: the document picker does not offer videos, which would get its label', async () => {
    renderUploads();

    await userEvent.upload(screen.getByTestId('attachment-binary-input'), video(1_000));

    expect(initMock).not.toHaveBeenCalled();
  });
});

describe('UploadCta — a slow connection (#1552)', () => {
  it('a photo arrives although its transfer outlasts the upload URLs', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const sign = signMock.getMockImplementation()!;
    let expiresAt = 0;
    signMock.mockImplementation((...args) => {
      expiresAt = Date.now() + 60_000;
      return sign(...args);
    });
    // Storage checks the expiry when a transfer starts.
    putMock.mockImplementation(async (url) => {
      if (Date.now() > expiresAt) return new Response(null, { status: 403 });
      if (url === put('original').url) vi.setSystemTime(Date.now() + 90_000);
      return new Response(null, { status: 200 });
    });
    renderUploads();

    pick('photo', file('dach.jpg', 'image/jpeg'));

    expect(Object.keys(await uploaded(1))).toEqual(['dach.jpg']);
  });

  it('of ten files, at most two upload at a time, and all arrive', async () => {
    const names = Array.from({ length: 10 }, (_, i) => `foto-${i}.jpg`);
    const running = new Set<string>();
    let most = 0;
    const init = initMock.getMockImplementation()!;
    initMock.mockImplementation((projectId, input) => {
      running.add(`id-of-${input.fileName}`);
      most = Math.max(most, running.size);
      return init(projectId, input);
    });
    putMock.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return new Response(null, { status: 200 });
    });
    completeMock.mockImplementation(async (_projectId, id: string) => {
      running.delete(id);
      return { ok: true, data: {} };
    });
    renderUploads();

    pick('photo', ...names.map((name) => file(name, 'image/jpeg')));

    expect(Object.keys(await uploaded(10)).sort()).toEqual(names);
    expect(most).toBe(2);
  });

  it('of the failed files started again, at most two upload at a time', async () => {
    initMock.mockResolvedValue(refused('Fehler.'));
    renderUploads();
    pick('photo', ...['a.jpg', 'b.jpg', 'c.jpg'].map((name) => file(name, 'image/jpeg')));
    await waitFor(() => expect(screen.getAllByTestId('upload-failed-row')).toHaveLength(3));
    initMock.mockClear();
    initMock.mockImplementation(() => new Promise(() => {}));

    screen.getAllByRole('button', { name: 'Erneut versuchen' }).forEach((b) => fireEvent.click(b));

    await waitFor(() => expect(initMock).toHaveBeenCalledTimes(2));
    await expect(
      waitFor(() => expect(initMock).toHaveBeenCalledTimes(3), { timeout: 100 }),
    ).rejects.toThrow();
  });

  it('a file that has arrived makes way although the list does not load', async () => {
    listMock.mockReturnValue(new Promise(() => {}));
    renderUploads();

    pick('photo', ...['a.jpg', 'b.jpg', 'c.jpg'].map((name) => file(name, 'image/jpeg')));

    expect(Object.keys(await uploaded(3)).sort()).toEqual(['a.jpg', 'b.jpg', 'c.jpg']);
  });

  it('names a document over the cap at once, not when its turn comes', async () => {
    initMock.mockImplementation(() => new Promise(() => {}));
    renderUploads();
    pick('photo', file('a.jpg', 'image/jpeg'), file('b.jpg', 'image/jpeg'));
    await waitFor(() => expect(initMock).toHaveBeenCalledTimes(2));

    pick('binary', file('plan.pdf', 'application/pdf', CAP + 1));

    expect(await screen.findByTestId('upload-failed-row')).toHaveTextContent('plan.pdf');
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
      'a video over the video cap after shrinking',
      () => {
        shrinkVideoMock.mockImplementation(encodedTo('video/mp4', VIDEO_CAP + 1));
        pick('photo', file('clip.mp4', 'video/mp4', VIDEO_CAP + 2));
      },
      ['clip.mp4', 'Video zu groß. Bitte ein kürzeres aufnehmen.'],
    ],
    [
      'a video over the video cap that cannot be shrunk',
      () => {
        shrinkVideoMock.mockRejectedValue(new Error('no encoder'));
        pick('photo', file('clip.mp4', 'video/mp4', VIDEO_CAP + 1));
      },
      ['clip.mp4', 'Video zu groß. Bitte ein kürzeres aufnehmen.'],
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
    renderUploads();

    act();

    const alert = await screen.findByRole('alert');
    for (const text of texts) expect(alert).toHaveTextContent(text);
    // The same file would be refused again.
    expect(screen.queryByRole('button', { name: 'Erneut versuchen' })).toBeNull();
    expect(initMock).not.toHaveBeenCalled();
    expect(putMock).not.toHaveBeenCalled();
  });

  it('AC-831: names the refused files of a drop whose other files upload', async () => {
    renderUploads();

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
  /** The first transfer of this object ends so; every other one succeeds. */
  const failPutOnce = (name: 'original' | 'thumbnail', answer: () => Promise<Response>) => {
    let failed = false;
    putMock.mockImplementation(async (url) => {
      if (failed || url !== put(name).url) return new Response(null, { status: 200 });
      failed = true;
      return answer();
    });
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
      'the server refuses to sign it',
      () => signMock.mockResolvedValueOnce(refused('Ein interner Fehler ist aufgetreten.')),
      'Ein interner Fehler ist aufgetreten',
    ],
    [
      'the storage refuses the photo',
      () => failPutOnce('original', async () => new Response(null, { status: 503 })),
      'Übertragung fehlgeschlagen',
    ],
    [
      'the storage refuses the thumbnail',
      () => failPutOnce('thumbnail', async () => new Response(null, { status: 503 })),
      'Übertragung fehlgeschlagen',
    ],
    [
      'the content is missing at completion',
      () =>
        completeMock.mockResolvedValueOnce(
          refused('Datei wurde nicht vollständig übertragen.', 'CONFLICT'),
        ),
      'nicht vollständig übertragen',
    ],
  ])(
    'AC-832: when %s, says so naming the file, which can be started again whole',
    async (_case, fail, message) => {
      fail();
      renderUploads();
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

  it('AC-832: a file that breaks off three times although the app can be reached fails, while the others go on', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    signMock.mockImplementation(async (_projectId, id: string) => ({
      ok: true,
      data: { originalUpload: put(id) },
    }));
    let attempts = 0;
    putMock.mockImplementation(async (url) => {
      if (url !== put('id-of-plan.pdf').url) return new Response(null);
      attempts += 1;
      throw new TypeError('connection reset');
    });
    renderUploads();
    pick('binary', file('plan.pdf', 'application/pdf'));
    await waitFor(() => expect(attempts).toBe(1));
    pick('binary', file('a.pdf', 'application/pdf'));
    pick('binary', file('b.pdf', 'application/pdf'));

    expect(Object.keys(await uploaded(2)).sort()).toEqual(['a.pdf', 'b.pdf']);
    expect(failedRows()).toEqual([]);

    await untilAfterPauses(() => failedRows().length > 0);
    const row = await failedRow('plan.pdf');
    expect(row).toHaveTextContent('Netzwerkfehler');
    expect(attempts).toBe(3);
    // Nor does it go on without the user.
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(attempts).toBe(3);
    expect(within(row).getByRole('button', { name: 'Erneut versuchen' })).toBeInTheDocument();
  });

  describe('AC-811: started again after the answer to its completion was lost', () => {
    async function startAgain() {
      renderUploads();
      pick('photo', file('dach.jpg', 'image/jpeg'));
      const row = await failedRow('dach.jpg');
      initMock.mockClear();
      putMock.mockClear();
      await userEvent.click(within(row).getByRole('button', { name: 'Erneut versuchen' }));
    }

    it('a file is not uploaded a second time', async () => {
      completeMock.mockResolvedValueOnce(refused('Fehler.'));

      await startAgain();

      await waitFor(() => expect(screen.queryByTestId('upload-bar')).not.toBeInTheDocument());
      expect(completeMock.mock.calls.map(([, id]) => id)).toEqual([
        'id-of-dach.jpg',
        'id-of-dach.jpg',
      ]);
      expect(initMock).not.toHaveBeenCalled();
      expect(putMock).not.toHaveBeenCalled();
    });

    it.each(['CONFLICT', 'NOT_FOUND'])(
      'a file is uploaded whole if the server answers %s',
      async (code) => {
        completeMock
          .mockResolvedValueOnce(refused('Fehler.'))
          .mockResolvedValueOnce(refused('Fehler.', code));

        await startAgain();

        await waitFor(() => expect(screen.queryByTestId('upload-bar')).not.toBeInTheDocument());
        expect(initMock).toHaveBeenCalledTimes(1);
        expect(putMock).toHaveBeenCalledTimes(2);
        expect(completeMock).toHaveBeenCalledTimes(3);
      },
    );
  });

  it('AC-832: a failed file stays until it is dismissed or its own new upload succeeds', async () => {
    const failing = new Set(['dach.jpg', 'keller.jpg', 'flur.jpg']);
    const succeed = initMock.getMockImplementation()!;
    initMock.mockImplementation(async (projectId, input) =>
      failing.has(input.fileName) ? refused('Fehler.') : succeed(projectId, input),
    );
    renderUploads();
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
    // Nor does it count as still uploading.
    await waitFor(() => expect(screen.queryByTestId('upload-progress')).not.toBeInTheDocument());

    await userEvent.click(
      within(await failedRow('dach.jpg')).getByRole('button', { name: 'Verwerfen' }),
    );
    expect(names()).toEqual(['flur.jpg']);
  });
});

const percent = () =>
  Number(/(\d+) %/.exec(screen.getByTestId('upload-progress').textContent)?.[1]);

it('AC-916: a photo and its thumbnail count as one transfer', async () => {
  const transfers: (() => void)[] = [];
  putMock.mockImplementation((_url, body, reportSent) => {
    reportSent(body.size);
    return new Promise((resolve) => transfers.push(() => resolve(new Response(null))));
  });
  renderUploads();
  pick('photo', file('dach.jpg', 'image/jpeg'));

  await waitFor(() => expect(percent()).toBeGreaterThan(0));
  expect(percent()).toBeLessThan(50);
  transfers[0]!();

  await waitFor(() => expect(percent()).toBe(100));
});

it('AC-916: a video advances while it is shrunk, and on from there while it is sent', async () => {
  let endShrinking!: () => void;
  let reportShrunk!: (share: number) => void;
  shrinkVideoMock.mockImplementation((picked, _signal, onProgress) => {
    reportShrunk = onProgress;
    return new Promise((resolve) => (endShrinking = () => resolve(picked)));
  });
  putMock.mockImplementation((_url, body, reportSent) => {
    reportSent(body.size);
    return new Promise(() => {});
  });
  renderUploads();
  pick('photo', file('clip.mp4', 'video/mp4', 1_000));
  await waitFor(() => expect(shrinkVideoMock).toHaveBeenCalled());

  act(() => reportShrunk(0.5));
  expect(percent()).toBe(25);
  act(() => reportShrunk(1));
  expect(percent()).toBe(50);

  endShrinking();
  await waitFor(() => expect(percent()).toBeGreaterThan(50));
});

it('AC-916: a video whose transfer breaks off falls back to what was shrunk', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  encodeVideoThumbnailMock.mockResolvedValue(null);
  let breakOff!: () => void;
  putMock.mockImplementation((_url, body, reportSent) => {
    reportSent(body.size * 0.9);
    return new Promise((_resolve, reject) => (breakOff = () => reject(new TypeError())));
  });
  renderUploads();
  pick('photo', file('clip.mp4', 'video/mp4', 1_000));
  await waitFor(() => expect(percent()).toBeGreaterThan(50));

  breakOff();

  await waitFor(() => expect(percent()).toBe(50));
});

describe('UploadCta — a connection that hangs (AC-917)', () => {
  const never = () => new Promise<never>(() => {});
  const photos = (...names: string[]) => names.map((name) => file(name, 'image/jpeg'));
  // Sorted: two uploads start together, and either may get ahead.
  const started = () => initMock.mock.calls.map(([, input]) => input.fileName).sort();

  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));

  it.each([
    ['the start', initMock, () => initMock.mockImplementationOnce(never)],
    ['the signature', signMock, () => signMock.mockImplementationOnce(never)],
    ['the transfer', putMock, () => putMock.mockImplementationOnce(never)],
    ['the completion', completeMock, () => completeMock.mockImplementationOnce(never)],
  ])('AC-917: %s counts as lost after 30 s, and all files arrive', async (_case, request, hang) => {
    hang();
    hang();
    renderUploads();
    pick('photo', ...photos('a.jpg', 'b.jpg', 'c.jpg'));
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2));

    await act(() => vi.advanceTimersByTimeAsync(25_000));
    expect(screen.queryByTestId('uploads-wait')).not.toBeInTheDocument();
    expect(started()).toEqual(['a.jpg', 'b.jpg']);

    await act(() => vi.advanceTimersByTimeAsync(6_000));
    expect(screen.getByTestId('uploads-wait')).toBeInTheDocument();
    await untilAfterPauses(() => screen.queryByTestId('upload-bar') === null);
    expect(screen.queryByTestId('upload-bar')).not.toBeInTheDocument();
    expect(new Set(started())).toEqual(new Set(['a.jpg', 'b.jpg', 'c.jpg']));
  });

  it('AC-917: a slow transfer that goes on does not fail', async () => {
    const answer = deferred<Response>();
    putMock.mockReturnValue(answer.promise);
    renderUploads();
    pick('binary', file('plan.pdf', 'application/pdf'));
    await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
    const reportSent = putMock.mock.calls[0]![2];

    for (const sent of [1, 2, 3, 4]) {
      await act(() => vi.advanceTimersByTimeAsync(25_000));
      act(() => reportSent(sent));
    }
    answer.resolve(new Response(null));

    expect(Object.keys(await uploaded(1))).toEqual(['plan.pdf']);
  });

  it.each<[string, () => Promise<unknown>]>([
    ['that stalls', () => vi.advanceTimersByTimeAsync(31_000)],
    ['of a user who is signed out', async () => useAuthStore.getState().handleSessionExpired()],
  ])('#1530: ends a transfer %s', async (_case, end) => {
    putMock.mockImplementation(never);
    renderUploads();
    pick('binary', file('plan.pdf', 'application/pdf'));
    await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
    const aborted = putMock.mock.calls[0]![3];
    expect(aborted.aborted).toBe(false);

    await act(end);

    expect(aborted.aborted).toBe(true);
  });

  it('#1530: a transfer that went on while the phone slept does not fail on waking', async () => {
    const answer = deferred<Response>();
    putMock.mockReturnValue(answer.promise);
    renderUploads();
    pick('binary', file('plan.pdf', 'application/pdf'));
    await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));

    // Asleep, no timer runs; the overdue one runs before the news of the transfer.
    await act(async () => void vi.advanceTimersToNextTimer());
    answer.resolve(new Response(null));

    expect(Object.keys(await uploaded(1))).toEqual(['plan.pdf']);
  });
});

describe('UploadCta — files that did not arrive (AC-875, AC-876)', () => {
  const never = () => new Promise<never>(() => {});
  const pdf = (name: string, size?: number) => file(name, 'application/pdf', size);
  const notice = () => screen.findByTestId('unfinished-uploads');
  const missing = async () =>
    within(await notice())
      .getAllByRole('listitem')
      .map((item) => item.textContent);
  const inFlight = (count: number) => waitFor(() => expect(initMock).toHaveBeenCalledTimes(count));

  /** Opens the project page's upload area, whose lists load beside it. */
  async function open(projectId = 'p-42') {
    const page = renderUploads(projectId);
    await useAttachmentStore.getState().fetchForProject(projectId);
    return page;
  }

  /** The browser frees them within moments, not at once. */
  const locksFreed = () =>
    waitFor(async () => expect((await navigator.locks.query()).held).toEqual([]));

  /** Signs out, which ends the running uploads, and in again. */
  async function signInAgain(id = 'u-1'): Promise<void> {
    cleanup();
    useAuthStore.getState().handleSessionExpired();
    await locksFreed();
    signIn(id);
  }

  /** Leaves these files behind as unfinished uploads of `u-1`. */
  async function lose(projectId: string, ...files: (string | File)[]): Promise<void> {
    cleanup();
    initMock.mockClear();
    initMock.mockImplementation(never);
    await open(projectId);
    drop(...files.map((lost) => (typeof lost === 'string' ? pdf(lost) : lost)));
    // The others wait for their turn (#1552).
    await inFlight(Math.min(files.length, 2));
    await signInAgain();
  }

  it('AC-875: names each file with the time it was picked', async () => {
    vi.spyOn(Date.prototype, 'toISOString').mockReturnValue('2026-04-20T10:05:00.000Z');
    await lose('p-42', 'plan.pdf', 'aufmass.pdf');

    await open();

    expect(await missing()).toEqual([
      expect.stringMatching(/plan\.pdf.*20\.04\.2026 12:05/),
      expect.stringMatching(/aufmass\.pdf.*20\.04\.2026 12:05/),
    ]);
    expect(await notice()).toHaveTextContent(
      'Diese Dateien wurden nicht hochgeladen. Bitte erneut hinzufügen.',
    );
  });

  it('AC-875: names a file whose failed upload the user neither retried nor dismissed', async () => {
    initMock.mockResolvedValue(refused('Fehler.'));
    await open();
    drop(pdf('plan.pdf'));
    await screen.findByTestId('upload-failed-row');
    await signInAgain();

    await open();

    expect(await missing()).toEqual([expect.stringContaining('plan.pdf')]);
  });

  it('AC-875: names only the files of that user and that project', async () => {
    await lose('p-42', 'plan.pdf');
    await lose('p-7', 'skizze.pdf');
    await signInAgain('u-2');
    await open();
    drop(pdf('angebot.pdf'));
    await inFlight(2);
    await signInAgain('u-2');

    await open();
    expect(await missing()).toEqual([expect.stringContaining('angebot.pdf')]);

    await signInAgain('u-1');
    await open();
    expect(await missing()).toEqual([expect.stringContaining('plan.pdf')]);
  });

  it('AC-876: a new pick removes the file of its name and size, and is itself named if it does not arrive', async () => {
    await lose('p-42', pdf('image.pdf', 3), pdf('image.pdf', 4));
    // The list never loads, so the user picks before the notice shows (#1619).
    listMock.mockImplementationOnce(never);
    initMock.mockClear();
    renderUploads();
    void useAttachmentStore.getState().fetchForProject('p-42');
    drop(pdf('image.pdf', 3));
    await inFlight(1);
    await signInAgain();
    await open();
    const image = expect.stringContaining('image.pdf');
    expect(await missing()).toEqual([image, image]);

    drop(pdf('image.pdf', 3));
    expect(await missing()).toEqual([image]);

    drop(pdf('image.pdf', 4));
    expect(screen.queryByTestId('unfinished-uploads')).not.toBeInTheDocument();
  });

  it('AC-876: a file picked again leaves the notice when its first upload arrives', async () => {
    const photo = () => file('image.jpg', 'image/jpeg', 700);
    initMock.mockResolvedValueOnce(refused('Fehler.'));
    await open();
    pick('photo', photo());
    const failed = await screen.findByTestId('upload-failed-row');
    initMock.mockImplementationOnce(never);
    pick('photo', photo());
    await inFlight(2);

    await userEvent.click(within(failed).getByRole('button', { name: 'Erneut versuchen' }));
    await uploaded(1);
    await signInAgain();
    await lose('p-42', 'plan.pdf');
    await open();

    expect(await missing()).toEqual([expect.stringContaining('plan.pdf')]);
  });

  it('AC-876: a file that arrived on the second pick stays out while its first upload goes on', async () => {
    const answer = deferred<ApiResult<AttachmentInitResponse>>();
    initMock.mockReturnValueOnce(answer.promise);
    signMock.mockResolvedValue(refused('Fehler.')).mockResolvedValueOnce({
      ok: true,
      data: { originalUpload: put('original') },
    });
    await open();
    drop(pdf('image.pdf'));
    await inFlight(1);
    drop(pdf('image.pdf'));
    await uploaded(1);

    answer.resolve({
      ok: true,
      data: { attachment: { id: 'first' }, originalHeader: stubHeader() } as AttachmentInitResponse,
    });
    await screen.findByTestId('upload-failed-row');
    await signInAgain();
    await lose('p-42', 'plan.pdf');
    await open();

    expect(await missing()).toEqual([expect.stringContaining('plan.pdf')]);
  });

  it('AC-876: a new pick removes a file that another tab has already removed', async () => {
    await lose('p-42', 'plan.pdf');
    await open();
    await notice();
    window.localStorage.clear();

    drop(pdf('plan.pdf'));

    expect(screen.queryByTestId('unfinished-uploads')).not.toBeInTheDocument();
  });

  const failedRows = async (count: number) => {
    await waitFor(() => expect(screen.getAllByTestId('upload-failed-row')).toHaveLength(count));
    return screen.getAllByTestId('upload-failed-row');
  };
  const dismissRow = (row: HTMLElement) =>
    userEvent.click(within(row).getByRole('button', { name: 'Verwerfen' }));

  it.each([
    ['still shows as failed', false],
    ['runs again', true],
  ])(
    'AC-875: names a file whose second pick was dismissed while its first %s',
    async (_case, retried) => {
      initMock.mockResolvedValue(refused('Fehler.'));
      // Failed before, and not to be taken for the first pick.
      await open('p-7');
      drop(pdf('image.pdf', 3));
      await failedRows(1);
      cleanup();
      await open();
      drop(pdf('plan.pdf', 3), pdf('image.pdf', 4));
      await failedRows(3);

      drop(pdf('image.pdf', 3));
      await failedRows(4);
      drop(pdf('image.pdf', 3));
      const [first, second] = (await failedRows(5)).slice(3);

      await dismissRow(second!);
      if (retried) {
        initMock.mockImplementation(never);
        await userEvent.click(within(first!).getByRole('button', { name: 'Erneut versuchen' }));
        await inFlight(6);
      }
      await signInAgain();
      await open();

      const [image, plan] = ['image.pdf', 'plan.pdf'].map((n) => expect.stringContaining(n));
      expect((await missing()).sort()).toEqual([image, image, plan]);
    },
  );

  it('AC-875: names a video whose second pick was refused while its first still shows as failed', async () => {
    const video = () => file('clip.mp4', 'video/mp4', VIDEO_CAP + 1);
    initMock.mockResolvedValueOnce(refused('Fehler.'));
    await open();
    pick('photo', video());
    await failedRows(1);
    // Not shrunk this time, so it is over the cap.
    shrinkVideoMock.mockRejectedValueOnce(new Error('no encoder'));
    pick('photo', video());
    await failedRows(2);
    await signInAgain();
    await open();

    expect(await missing()).toEqual([expect.stringContaining('clip.mp4')]);
  });

  it('AC-875: names a file whose second pick was dismissed while its first upload ran, until that arrives', async () => {
    completeMock.mockImplementation(never);
    await open();
    drop(pdf('image.pdf'));
    await uploaded(1);
    initMock.mockResolvedValueOnce(refused('Fehler.'));
    drop(pdf('image.pdf'));
    await dismissRow((await failedRows(1))[0]!);
    await signInAgain();
    await open();
    expect(await missing()).toEqual([expect.stringContaining('image.pdf')]);

    // The server completed it, which the page did not live to see.
    listMock.mockResolvedValueOnce({ ok: true, data: { data: [{ id: 'id-of-image.pdf' }] } });
    await useAttachmentStore.getState().fetchForProject('p-42');

    await waitFor(() => expect(screen.queryByTestId('unfinished-uploads')).not.toBeInTheDocument());
  });

  it.each<[string, () => Promise<unknown>]>([
    [
      'arrived on another pick',
      async () => {
        initMock.mockResolvedValueOnce(refused('Fehler.'));
        initMock.mockResolvedValueOnce(refused('Fehler.'));
        drop(pdf('image.pdf'), pdf('image.pdf'));
        const [, second] = await failedRows(2);
        drop(pdf('image.pdf'));
        await uploaded(1);
        await dismissRow(second!);
      },
    ],
    [
      'was refused on another pick',
      async () => {
        const photo = () => file('image.jpg', 'image/jpeg');
        encodeMock.mockImplementation(encodedTo('image/jpeg', CAP + 1));
        pick('photo', photo());
        await failedRows(1);
        encodeMock.mockRejectedValue(new Error('decode'));
        pick('photo', photo());
        const [, second] = await failedRows(2);
        await dismissRow(second!);
      },
    ],
  ])('AC-875: leaves out a dismissed file that %s', async (_case, act) => {
    await open();
    await act();
    await signInAgain();
    await lose('p-42', 'plan.pdf');

    await open();

    expect(await missing()).toEqual([expect.stringContaining('plan.pdf')]);
  });

  it('AC-876: hiding the notice removes it for good, on this project only', async () => {
    await lose('p-42', 'plan.pdf', 'aufmass.pdf');
    await lose('p-7', 'skizze.pdf');
    await open();
    await userEvent.click(within(await notice()).getByRole('button', { name: 'Ausblenden' }));
    expect(screen.queryByTestId('unfinished-uploads')).not.toBeInTheDocument();

    // Lost afterwards: shows that the notice has been worked out again.
    await lose('p-42', 'neu.pdf');
    await open();
    expect(await missing()).toEqual([expect.stringContaining('neu.pdf')]);

    cleanup();
    await open('p-7');
    expect(await missing()).toEqual([expect.stringContaining('skizze.pdf')]);
  });

  it('AC-876: a file that arrives after all leaves the notice', async () => {
    completeMock.mockImplementation(never);
    await open();
    drop(pdf('ok.pdf'));
    await uploaded(1);
    await signInAgain();
    await lose('p-42', 'plan.pdf');
    await open();
    expect(await missing()).toHaveLength(2);

    listMock.mockResolvedValueOnce({ ok: true, data: { data: [{ id: 'id-of-ok.pdf' }] } });
    await useAttachmentStore.getState().fetchForProject('p-42');

    await waitFor(async () =>
      expect(await missing()).toEqual([expect.stringContaining('plan.pdf')]),
    );
  });

  it.each<[string, () => Promise<unknown>]>([
    [
      'arrived',
      async () => {
        drop(pdf('ok.pdf'));
        await uploaded(1);
        await waitFor(() =>
          expect(screen.queryByTestId('upload-progress')).not.toBeInTheDocument(),
        );
      },
    ],
    [
      'was over the cap',
      async () => {
        drop(file('ok.pdf', 'application/pdf', CAP + 1));
        await screen.findByTestId('upload-failed-row');
      },
    ],
    [
      'was of another type',
      async () => {
        drop(file('ok.pdf', 'text/plain'));
        await screen.findByTestId('upload-validation-banner');
      },
    ],
    [
      'was dismissed after it failed',
      async () => {
        initMock.mockResolvedValueOnce(refused('Fehler.'));
        drop(pdf('ok.pdf'));
        const row = await screen.findByTestId('upload-failed-row');
        await userEvent.click(within(row).getByRole('button', { name: 'Verwerfen' }));
      },
    ],
  ])('AC-875: leaves out a file that %s', async (_case, act) => {
    await open();
    await act();
    await signInAgain();
    await lose('p-42', 'plan.pdf');

    await open();

    expect(await missing()).toEqual([expect.stringContaining('plan.pdf')]);
  });

  it('AC-875: leaves out a file that arrived although the page did not learn of it', async () => {
    completeMock.mockImplementation(never);
    await open();
    drop(pdf('ok.pdf'));
    await uploaded(1);
    await signInAgain();
    await lose('p-42', 'plan.pdf');

    const list = deferred<unknown>();
    listMock.mockReturnValueOnce(list.promise);
    const opened = open();
    // Unknown until the lists have loaded, so nothing is claimed yet.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByTestId('unfinished-uploads')).not.toBeInTheDocument();
    list.resolve({ ok: true, data: { data: [{ id: 'id-of-ok.pdf' }] } });
    await opened;
    expect(await missing()).toEqual([expect.stringContaining('plan.pdf')]);

    // Nor later, when the arrived file has been deleted.
    cleanup();
    await open();
    expect(await missing()).toEqual([expect.stringContaining('plan.pdf')]);
  });

  it('AC-875: leaves out a file that another open tab is still uploading', async () => {
    await lose('p-42', 'plan.pdf');
    vi.resetModules();
    const otherTab = {
      ...(await import('@/state/attachmentStore')),
      ...(await import('@/state/authStore')),
    };
    otherTab.useAuthStore.setState({ authUser: { id: 'u-1' } as AuthUser });
    void otherTab.useAttachmentStore
      .getState()
      .uploadFile('p-42', pdf('laeuft.pdf'), { label: 'sonstiges', hasThumbnail: false });
    await inFlight(2);

    await open();
    expect(await missing()).toEqual([expect.stringContaining('plan.pdf')]);

    otherTab.useAuthStore.getState().handleSessionExpired();
    await locksFreed();
    cleanup();
    await open();
    expect(await missing()).toEqual([
      expect.stringContaining('plan.pdf'),
      expect.stringContaining('laeuft.pdf'),
    ]);
  });

  it('AC-875: names a file whose page the user left, until the browser brings that page back', async () => {
    const pageEvent = (type: string) =>
      window.dispatchEvent(new PageTransitionEvent(type, { persisted: true }));
    await lose('p-42', 'plan.pdf');
    await open();
    drop(pdf('verlassen.pdf'));
    await inFlight(2);
    cleanup();
    const pageLeft = useAttachmentStore.getState();

    // The browser keeps the page the user leaves, its uploads included.
    pageEvent('pagehide');
    await locksFreed();
    vi.resetModules();
    const { UploadCta: NewUploadCta } = await import('@/ui/detail/UploadCta');
    const newPage = {
      ...(await import('@/state/attachmentStore')),
      ...(await import('@/state/authStore')),
    };
    newPage.useAuthStore.setState({ authUser: { id: 'u-1' } as AuthUser });
    await newPage.useAttachmentStore.getState().fetchForProject('p-42');
    render(<NewUploadCta projectId="p-42" />);
    expect(await missing()).toEqual([
      expect.stringContaining('plan.pdf'),
      expect.stringContaining('verlassen.pdf'),
    ]);
    cleanup();

    pageEvent('pageshow');
    expect(Object.keys(pageLeft.pendingUploads)).toHaveLength(1);
    await open();
    expect(await missing()).toEqual([expect.stringContaining('plan.pdf')]);
  });

  it('AC-875: leaves out a file picked while the project is still opening', async () => {
    await lose('p-42', 'plan.pdf');
    const locksBeforeThePick = await navigator.locks.query();
    vi.spyOn(navigator.locks, 'query').mockResolvedValueOnce(locksBeforeThePick);

    const opened = open();
    drop(pdf('neu.pdf'));
    await opened;

    expect(await missing()).toEqual([expect.stringContaining('plan.pdf')]);
  });

  it('AC-875: a damaged entry does not hide the others', async () => {
    await lose('p-42', 'kaputt.pdf');
    for (const [key, damaged] of [
      [Object.keys(window.localStorage)[0]!, '{'],
      [`${Object.keys(window.localStorage)[0]!}-2`, '{"fileName":"kaputt.pdf"}'],
    ] as const) {
      window.localStorage.setItem(key, damaged);
    }
    await lose('p-42', 'plan.pdf');

    await open();

    expect(await missing()).toEqual([expect.stringContaining('plan.pdf')]);
  });

  it('#1509: uploads although the browser blocks its storage', async () => {
    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });
    await open();

    drop(pdf('plan.pdf'));

    expect(Object.keys(await uploaded(1))).toEqual(['plan.pdf']);
  });
});
