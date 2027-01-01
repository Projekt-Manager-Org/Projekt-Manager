/**
 * What the photo gallery and the document list share: a list that cannot be
 * loaded (AC-808), content that cannot be delivered (AC-436), everyone who may
 * delete a file being offered `Löschen` (AC-852), and closing what was opened (AC-856). Plus the document
 * preview (AC-416), whose frame an e2e test cannot look into, the download of an opened photo or video
 * (AC-416), and a video without a picture (AC-922).
 *
 * The Service Worker's request handler runs behind `fetch`, as it does in the
 * browser, so these tests span from the answer of the server or the storage to
 * what the user sees.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ATTACHMENT_CONFIG } from '@/config/attachmentConfig';
import { encodeDekMaterial, encryptBlob, generateDek } from '@/domain/clientEncryption';
import type { Attachment } from '@/domain/types';
import { handleEncryptedStorageRequest } from '@/sw/decryptHandler';

const listMock = vi.fn();

vi.mock('@/api/client', async (importActual) => ({
  ...((await importActual()) as Record<string, unknown>),
  attachmentApi: { list: (...args: unknown[]) => listMock(...args) },
}));

const { BinaryList } = await import('@/ui/detail/BinaryList');
const { PhotoGallery } = await import('@/ui/detail/PhotoGallery');
const { useAuthStore } = await import('@/state/authStore');
const { useAttachmentStore } = await import('@/state/attachmentStore');

const PHOTO: Attachment = {
  id: 'photo',
  projectId: 'p-42',
  status: 'ready',
  kind: 'photo',
  label: 'foto',
  fileName: 'dach.jpg',
  mimeType: 'image/jpeg',
  sizeBytes: 200_000,
  originalKey: 'o',
  thumbKey: 't',
  hasThumbnail: true,
  hiddenAt: null,
  createdAt: '2026-04-20T10:00:00Z',
  createdBy: { id: 'u-worker', displayName: 'Anna Arbeiter' },
};
const DOCUMENT: Attachment = {
  ...PHOTO,
  id: 'document',
  kind: 'binary',
  label: 'angebot',
  fileName: 'angebot.pdf',
  mimeType: 'application/pdf',
  thumbKey: null,
  hasThumbnail: false,
};

const VIDEO: Attachment = {
  ...PHOTO,
  id: 'video',
  kind: 'video',
  label: 'sonstiges',
  fileName: 'clip.mp4',
  mimeType: 'video/mp4',
};

const LISTS = [
  {
    list: 'photo gallery',
    element: <PhotoGallery projectId="p-42" />,
    items: () => screen.queryAllByTestId('attachment-thumbnail'),
  },
  {
    list: 'document list',
    element: <BinaryList projectId="p-42" bundleFileName="P-2026-042.zip" />,
    items: () => screen.queryAllByTestId('attachment-binary-row-document'),
  },
];
const [GALLERY, DOCUMENTS] = LISTS;

function signIn(id: string, role: string): void {
  useAuthStore.setState({
    authUser: {
      id,
      username: id,
      displayName: id,
      roles: [role],
      email: null,
      themePreference: 'system',
      pushMuted: false,
    },
    authError: null,
    sessionChecked: true,
  });
}

function listing(...data: Attachment[]): void {
  listMock.mockResolvedValue({ ok: true, data: { data } });
}

beforeEach(() => {
  listMock.mockReset();
  listing(PHOTO, DOCUMENT);
  signIn('u-owner', 'owner');
  useAttachmentStore.setState({ byProject: {}, loadErrorByProject: {}, pendingUploads: {} });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(LISTS)('$list', ({ element, items }) => {
  it.each([
    [
      'refused',
      async () => ({
        ok: false,
        error: { code: 'SERVER_ERROR', message: 'Ein interner Fehler ist aufgetreten.' },
        category: 'server_error',
        sessionExpired: false,
      }),
      'Ein interner Fehler ist aufgetreten.',
    ],
    [
      'answered by nobody',
      async () => {
        throw new TypeError('Failed to fetch');
      },
      'Netzwerkfehler',
    ],
  ])(
    'AC-808: a load that is %s shows a German error, not an empty list, and can be repeated',
    async (_case, answer, message) => {
      listMock.mockImplementationOnce(answer);
      render(element);

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(message);
      expect(screen.queryByText(/Keine Ergebnisse/)).not.toBeInTheDocument();

      await userEvent.click(within(alert).getByRole('button', { name: 'Erneut versuchen' }));

      await waitFor(() => expect(items()).toHaveLength(1));
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    },
  );

  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const grace = ATTACHMENT_CONFIG.workerSelfDeleteGraceMinutes;

  it.each<[string, string, string, number]>([
    ['the owner', 'owner', 'u-owner', grace + 1],
    ['the office', 'office', 'u-office', grace + 1],
    ['a worker, for a file just uploaded', 'worker', 'u-worker', grace - 1],
  ])('AC-852: Löschen is offered to %s', async (_case, role, userId, age) => {
    signIn(userId, role);
    listing({ ...PHOTO, createdAt: minutesAgo(age) }, { ...DOCUMENT, createdAt: minutesAgo(age) });
    render(element);

    await waitFor(() => expect(items()).toHaveLength(1));

    expect(screen.queryAllByRole('button', { name: 'Löschen' })).toHaveLength(1);
  });
});

/** What answers the page, the server about the content, and the storage about its bytes. */
interface Backend {
  page: (request: Request) => Promise<Response>;
  server: () => Promise<Response>;
  storage: () => Promise<Response>;
}

/** Serves both files' content; `failure` replaces one of the answers. */
async function serveContent(failure: Partial<Backend> = {}): Promise<void> {
  const dek = generateDek();
  const stored = await encryptBlob(new TextEncoder().encode('content'), dek);
  const backend: Backend = {
    page: handleEncryptedStorageRequest,
    server: async () =>
      Response.json({
        url: 'https://storage/object',
        expiresAt: '2026-04-20T10:05:00Z',
        wrappedDekVersion: 1,
        dekMaterial: encodeDekMaterial(dek),
        mimeType: 'application/pdf',
      }),
    storage: async () => new Response(stored.slice()),
    ...failure,
  };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    if (url.startsWith('/encrypted-storage/')) {
      return backend.page(new Request(new URL(url, 'http://localhost')));
    }
    if (url.includes('/download-url')) return backend.server();
    if (url === 'https://storage/object') return backend.storage();
    throw new Error(`unexpected request: ${url}`);
  });
}

const MISSING = 'Datei fehlt';
const UNREADABLE = 'Schlüssel nicht verfügbar';
const FAILED = 'Datei konnte nicht geladen werden';

const REASONS: Array<[string, Partial<Backend>, string]> = [
  [
    'missing in the storage',
    { storage: async () => new Response('NoSuchKey', { status: 404 }) },
    MISSING,
  ],
  [
    'of a key the server cannot open',
    { server: async () => Response.json({ code: 'DEK_UNWRAP_FAILED' }, { status: 422 }) },
    UNREADABLE,
  ],
  ['altered in the storage', { storage: async () => new Response(new Uint8Array(64)) }, UNREADABLE],
  [
    'refused by the server',
    { server: async () => Response.json({ code: 'VALIDATION_ERROR' }, { status: 422 }) },
    FAILED,
  ],
  [
    'behind a link that expired',
    { storage: async () => new Response('AccessDenied', { status: 403 }) },
    FAILED,
  ],
  [
    'out of reach',
    {
      storage: async () => {
        throw new TypeError('Failed to fetch');
      },
    },
    FAILED,
  ],
  [
    'requested without a connection',
    {
      server: async () => {
        throw new TypeError('Failed to fetch');
      },
    },
    FAILED,
  ],
  [
    'requested without a connection or Service Worker',
    {
      page: async () => {
        throw new TypeError('Failed to fetch');
      },
    },
    FAILED,
  ],
];

/** Each way to the content; `place` is where its failure is told. */
const WAYS = [
  {
    way: 'thumbnail',
    list: GALLERY,
    open: async () => {
      const image = (await screen.findByTestId('photo-thumb-photo')).querySelector('img')!;
      fireEvent.error(image);
    },
    place: () => GALLERY.items()[0]!,
  },
  {
    way: 'full view of a photo',
    list: GALLERY,
    open: async () => {
      await userEvent.click(await screen.findByTestId('photo-thumb-photo'));
    },
    place: () => screen.getByRole('dialog'),
  },
  {
    way: 'video',
    list: GALLERY,
    open: async () => {
      listing(VIDEO);
      await act(() => useAttachmentStore.getState().fetchForProject('p-42'));
      await userEvent.click(await screen.findByTestId('photo-thumb-video'));
    },
    place: () => screen.getByRole('dialog'),
  },
  {
    way: 'download of a document',
    list: DOCUMENTS,
    open: async () => {
      await userEvent.click(await screen.findByRole('button', { name: 'Herunterladen' }));
    },
    place: () => DOCUMENTS.items()[0]!,
  },
  {
    way: 'preview of a document',
    list: DOCUMENTS,
    open: async () => {
      await userEvent.click(await screen.findByRole('button', { name: 'Ansehen' }));
    },
    place: () => DOCUMENTS.items()[0]!,
  },
];

describe.each(WAYS)('content that cannot be delivered — $way', ({ list, open, place }) => {
  it.each(REASONS)('AC-436: content %s is reported as that', async (_case, failure, message) => {
    const save = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    await serveContent(failure);
    render(list.element);

    await open();

    await waitFor(() => expect(place()).toHaveTextContent(message));
    for (const other of [MISSING, UNREADABLE, FAILED].filter((m) => m !== message)) {
      expect(place()).not.toHaveTextContent(other);
    }
    // Neither a broken image nor the error's text in place of the content.
    expect(place().querySelector('img, iframe, video')).toBeNull();
    expect(save).not.toHaveBeenCalled();
    expect(list.items()).toHaveLength(1);
  });
});

describe('opened content', () => {
  // jsdom has no object URLs.
  beforeEach(() => {
    vi.stubGlobal(
      'URL',
      class extends URL {
        static override createObjectURL = () => 'blob:preview';
        static override revokeObjectURL = () => {};
      },
    );
  });

  describe.each([
    ['Escape', () => userEvent.keyboard('{Escape}')],
    ['×', () => userEvent.click(screen.getByRole('button', { name: 'Schließen' }))],
  ])('AC-856: %s closes', (_how, close) => {
    it.each([
      ['the full view of a photo', GALLERY, () => screen.findByTestId('photo-thumb-photo')],
      ['a video', GALLERY, () => screen.findByTestId('photo-thumb-video')],
      [
        'the preview of a document',
        DOCUMENTS,
        () => screen.findByRole('button', { name: 'Ansehen' }),
      ],
    ])('%s', async (_case, list, opener) => {
      listing(PHOTO, VIDEO, DOCUMENT);
      await serveContent();
      render(list.element);
      await userEvent.click(await opener());
      await screen.findByRole('dialog');

      await close();

      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
  });
});

describe('document preview', () => {
  it('AC-416: shows the content of the chosen document as a PDF', async () => {
    listing(PHOTO, DOCUMENT, { ...DOCUMENT, id: 'other', fileName: 'anderes.pdf' });
    await serveContent();
    const requests = vi.spyOn(globalThis, 'fetch');
    const createObjectURL = vi.fn((_content: Blob) => 'blob:preview');
    vi.stubGlobal(
      'URL',
      class extends URL {
        static override createObjectURL = createObjectURL;
        static override revokeObjectURL = () => {};
      },
    );
    render(DOCUMENTS.element);

    await userEvent.click(await screen.findByTestId('attachment-view-other'));

    const preview = await screen.findByRole('dialog', { name: 'anderes.pdf' });
    expect(preview.querySelector('iframe')).toHaveAttribute('src', 'blob:preview');
    const content = createObjectURL.mock.calls[0]![0];
    expect(await content.text()).toBe('content');
    expect(content.type).toBe('application/pdf');
    expect(String(requests.mock.calls[0]![0])).toBe('/encrypted-storage/p-42/other.original');
  });
});

describe('opened photo or video', () => {
  it.each([PHOTO, VIDEO])(
    'AC-416: a $kind is downloaded as stored, under its file name',
    async (opened) => {
      const content = new Map<string, Blob>();
      vi.stubGlobal(
        'URL',
        class extends URL {
          static override createObjectURL = (blob: Blob) => {
            const url = `blob:${content.size}`;
            content.set(url, blob);
            return url;
          };
          static override revokeObjectURL = () => {};
        },
      );
      const saved: Array<{ name: string; url: string }> = [];
      vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
        this: HTMLAnchorElement,
      ) {
        saved.push({ name: this.download, url: this.href });
      });
      listing({ ...opened, id: 'other', fileName: 'other' }, opened);
      await serveContent();
      const requests = vi.spyOn(globalThis, 'fetch');
      render(GALLERY.element);
      await userEvent.click(await screen.findByTestId(`photo-thumb-${opened.id}`));

      const dialog = screen.getByRole('dialog');
      await userEvent.click(await within(dialog).findByRole('button', { name: 'Herunterladen' }));

      await waitFor(() => expect(saved).toHaveLength(1));
      expect(saved[0]!.name).toBe(opened.fileName);
      expect(await content.get(saved[0]!.url)!.text()).toBe('content');
      // Not the thumbnail: `serveContent` answers both alike.
      const delivered = requests.mock.calls
        .map(([url]) => String(url))
        .filter((url) => url.startsWith('/encrypted-storage/'));
      expect(new Set(delivered)).toEqual(
        new Set([`/encrypted-storage/p-42/${opened.id}.original`]),
      );
    },
  );

  it('AC-436: a photo that arrives but cannot be shown is reported, not a broken image', async () => {
    vi.stubGlobal(
      'URL',
      class extends URL {
        static override createObjectURL = () => 'blob:photo';
        static override revokeObjectURL = () => {};
      },
    );
    await serveContent();
    render(GALLERY.element);
    await userEvent.click(await screen.findByTestId('photo-thumb-photo'));
    const dialog = screen.getByRole('dialog');
    await waitFor(() => expect(dialog.querySelector('img')).toBeInTheDocument());

    fireEvent.error(dialog.querySelector('img')!);

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(FAILED);
    expect(dialog.querySelector('img')).toBeNull();
  });
});

describe('a video whose picture the browser cannot show', () => {
  it.each([
    // It plays the sound and reports no error.
    [
      'has no decoder for the picture',
      (el: HTMLElement) => {
        fireEvent.loadedMetadata(el);
        fireEvent.loadedData(el);
      },
    ],
    ['has no decoder at all', (el: HTMLElement) => fireEvent.error(el)],
  ])('AC-922: says so and offers the download when it %s', async (_case, react) => {
    vi.stubGlobal(
      'URL',
      class extends URL {
        static override createObjectURL = () => 'blob:clip';
        static override revokeObjectURL = () => {};
      },
    );
    const saved: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push(this.download);
    });
    // Where it was picked, the browser could not make a thumbnail of it either.
    listing({ ...VIDEO, thumbKey: null, hasThumbnail: false });
    await serveContent();
    render(GALLERY.element);
    const tile = await screen.findByTestId('photo-thumb-video');
    expect(tile).toHaveTextContent('20.04.2026');
    expect(tile.querySelector('img')).toBeNull();
    await userEvent.click(tile);
    const dialog = screen.getByRole('dialog');
    const video = () => dialog.querySelector('video');
    await waitFor(() => expect(video()).toBeInTheDocument());
    // jsdom: `videoWidth` is 0.
    react(video()!);

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Dieser Browser kann das Bild des Videos nicht anzeigen.',
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Herunterladen' }));

    expect(saved).toEqual(['clip.mp4']);
  });
});

describe('content that can be delivered after all', () => {
  it('AC-436: a document downloaded at the second attempt is no longer reported', async () => {
    const save = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    await serveContent({ storage: async () => new Response(null, { status: 503 }) });
    render(DOCUMENTS.element);
    const download = await screen.findByRole('button', { name: 'Herunterladen' });
    await userEvent.click(download);
    await screen.findByText(FAILED);

    await serveContent();
    await userEvent.click(download);

    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(FAILED)).not.toBeInTheDocument();
  });

  it('#519: photos requested before the Service Worker took over load once it has', async () => {
    const serviceWorker = new EventTarget();
    Object.defineProperty(navigator, 'serviceWorker', { value: serviceWorker, configurable: true });
    try {
      // The Service Worker takes over before the reason is known (#1372).
      let answer!: (response: Response) => void;
      vi.stubGlobal('fetch', () => new Promise((resolve) => (answer = resolve)));
      render(GALLERY.element);
      const image = (await screen.findByTestId('photo-thumb-photo')).querySelector('img')!;
      fireEvent.error(image);
      await screen.findByText(FAILED);

      act(() => void serviceWorker.dispatchEvent(new Event('controllerchange')));
      await act(async () => answer(Response.json({}, { status: 404 })));

      const again = await screen.findByTestId('photo-thumb-photo');
      expect(again.querySelector('img')).not.toBe(image);
    } finally {
      Reflect.deleteProperty(navigator, 'serviceWorker');
    }
  });
});
