/**
 * ZIP download of a project's attachments: distinct names (AC-805), missing
 * files (AC-801), failures (AC-806, AC-418). That the browser saves the
 * content as uploaded (AC-804) is `e2e/attachment-zip.spec.ts`.
 *
 * The save step (`saveStreamAsDownload`) is mocked: the test reads the
 * archive stream it receives, as the browser would. A stream that
 * closes is a complete download; one that errors is a failed download.
 * `downloadAttachmentsZip` resolves once the download has ended.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { unzipSync } from 'fflate';
import type { ApiResult, BulkFetchResponse } from '@/api/client';
import type { Attachment } from '@/domain/types';
import { ATTACHMENT_CONFIG } from '@/config/attachmentConfig';
import { STRINGS } from '@/config/strings';
import { encodeDekMaterial, encryptBlob, generateDek } from '@/domain/clientEncryption';

type BulkFetchResult = ApiResult<BulkFetchResponse>;

const bulkFetchMock =
  vi.fn<(projectId: string, attachmentIds: string[]) => Promise<BulkFetchResult>>();
const saveMock = vi.fn<(stream: ReadableStream<Uint8Array>, fileName: string) => Promise<void>>();

vi.mock('@/api/client', async (importActual) => {
  const actual = (await importActual()) as Record<string, unknown>;
  return {
    ...actual,
    attachmentApi: {
      bulkFetch: (...args: unknown[]) =>
        bulkFetchMock(...(args as Parameters<typeof bulkFetchMock>)),
    },
  };
});

vi.mock('@/sw/streamDownload', () => ({
  saveStreamAsDownload: (...args: Parameters<typeof saveMock>) => saveMock(...args),
}));

const { downloadAttachmentsZip } = await import('@/state/attachmentZipDownload');
const { useToastStore } = await import('@/state/toastStore');

const BUNDLE = 'P-2026-042_Projekt.zip';

interface StoredFile {
  id: string;
  fileName: string;
  content: Uint8Array;
}

function attachmentOf(f: StoredFile): Attachment {
  return {
    id: f.id,
    projectId: 'proj-1',
    status: 'ready',
    kind: 'binary',
    label: 'sonstiges',
    fileName: f.fileName,
    mimeType: 'application/pdf',
    sizeBytes: f.content.byteLength,
    originalKey: `attachments/proj-1/${f.id}/original`,
    thumbKey: null,
    hasThumbnail: false,
    hiddenAt: null,
    createdAt: '2026-04-20T10:00:00Z',
    createdBy: { id: 'u-1', displayName: 'Test User' },
  };
}

type StorageAnswer = number | Promise<Response>;

/**
 * Encrypts each file under its own key, answers `bulkFetch` for any
 * subset of ids, and serves each ciphertext at its URL. `storage`
 * overrides the GET per id: a status (404 = stored content missing), or
 * a pending response.
 */
async function store(files: StoredFile[], storage: Record<string, StorageAnswer> = {}) {
  const byId = new Map(
    await Promise.all(
      files.map(async (f) => {
        const dek = generateDek();
        const ciphertext = await encryptBlob(f.content, dek);
        return [f.id, { ciphertext, dekMaterial: encodeDekMaterial(dek) }] as const;
      }),
    ),
  );
  bulkFetchMock.mockImplementation(async (_projectId, ids) => ({
    ok: true,
    data: {
      data: ids.map((id) => ({
        attachmentId: id,
        originalUrl: `https://storage/${id}.ct`,
        originalDekMaterial: byId.get(id)!.dekMaterial,
        wrappedDekVersion: 1,
        ciphertextSizeBytes: byId.get(id)!.ciphertext.byteLength,
      })),
    },
  }));
  const serve = (id: string) => new Response(byId.get(id)!.ciphertext.slice(0).buffer);
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    const id = /storage\/(.+)\.ct$/.exec(String(url))?.[1];
    if (!id || !byId.has(id)) throw new Error(`unexpected fetch ${String(url)}`);
    const answer = storage[id];
    if (answer === undefined) return serve(id);
    if (typeof answer === 'number') return new Response(null, { status: answer });
    await answer;
    return serve(id);
  });
  return { attachments: files.map(attachmentOf), fetchSpy };
}

/** What the browser ends up with: the archive bytes, or the stream's error. */
type Saved = { ok: true; bytes: Uint8Array } | { ok: false; error: unknown };

let saved: Promise<Saved> | null = null;

/** Reads the handed-over stream to its end, as the browser's download does. */
function readToEnd(stream: ReadableStream<Uint8Array>): Promise<Saved> {
  return new Response(stream).arrayBuffer().then(
    (buf) => ({ ok: true, bytes: new Uint8Array(buf) }),
    (error: unknown) => ({ ok: false, error }),
  );
}

/** The download's outcome, once `downloadAttachmentsZip` has resolved. */
async function outcome(): Promise<Saved | 'not started'> {
  return saved ? await saved : 'not started';
}

async function archiveOf(): Promise<Record<string, Uint8Array>> {
  const result = await outcome();
  if (result === 'not started' || !result.ok) throw new Error(`no archive: ${String(result)}`);
  return unzipSync(result.bytes);
}

const text = (s: string) => new TextEncoder().encode(s);
const toasts = () => useToastStore.getState().toasts;

beforeEach(() => {
  bulkFetchMock.mockReset();
  saveMock.mockReset();
  saved = null;
  saveMock.mockImplementation(async (stream) => {
    saved = readToEnd(stream);
  });
  useToastStore.setState({ toasts: [] });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('downloadAttachmentsZip', () => {
  it('#1307: starts the download while later files are still being fetched', async () => {
    // A download that waits for every file first holds the whole archive
    // in memory (ADR-0024 § Bulk download: one in-flight file).
    const files: StoredFile[] = Array.from({ length: 3 }, (_, i) => ({
      id: `att-${i}`,
      fileName: `datei-${i}.pdf`,
      content: text(`content ${i}`),
    }));
    let release!: () => void;
    const lastFetch = new Promise<Response>((resolve) => {
      release = () => resolve(new Response());
    });
    const { attachments } = await store(files, { 'att-2': lastFetch });
    let handedOver: ReadableStream<Uint8Array> | null = null;
    saveMock.mockImplementation(async (stream) => {
      handedOver = stream;
    });

    const done = downloadAttachmentsZip('proj-1', attachments, BUNDLE);

    await vi.waitFor(() => expect(handedOver).not.toBeNull());
    const reader = handedOver!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(first.value!.byteLength).toBeGreaterThan(0);

    release();
    while (!(await reader.read()).done);
    await done;
  });
});

describe('downloadAttachmentsZip — distinct names (AC-805)', () => {
  it('keeps names differing at most in letter case distinct, across requests', async () => {
    const { bulkDownloadMaxFiles } = ATTACHMENT_CONFIG;
    // `a.txt` twice, an `a (2).txt` a naive suffix would clash with, and
    // an `A.txt` after the file cap, so in a later request.
    const names = ['a.txt', 'a.txt', 'a (2).txt'];
    const files: StoredFile[] = Array.from({ length: bulkDownloadMaxFiles + 1 }, (_, i) => ({
      id: `att-${i}`,
      fileName: names[i] ?? (i === bulkDownloadMaxFiles ? 'A.txt' : `other-${i}.txt`),
      content: text(`content ${i}`),
    }));
    const { attachments } = await store(files);

    await downloadAttachmentsZip('proj-1', attachments, BUNDLE);

    const result = await outcome();
    const entryNames: string[] = [];
    const archive = unzipSync((result as { bytes: Uint8Array }).bytes, {
      filter: (entry) => {
        entryNames.push(entry.name);
        return true;
      },
    });
    expect(new Set(entryNames.map((n) => n.toLowerCase())).size).toBe(files.length);
    expect(
      Object.values(archive)
        .map((b) => new TextDecoder().decode(b))
        .sort(),
    ).toEqual(files.map((f) => new TextDecoder().decode(f.content)).sort());
  });
});

describe('downloadAttachmentsZip — missing stored content (AC-801)', () => {
  it('leaves a file whose stored content is missing out of the archive and names it', async () => {
    const { attachments } = await store(
      [
        { id: 'att-gone', fileName: 'fehlt.pdf', content: text('x') },
        { id: 'att-here', fileName: 'da.pdf', content: text('present') },
      ],
      { 'att-gone': 404 },
    );

    await downloadAttachmentsZip('proj-1', attachments, BUNDLE);

    expect(Object.keys(await archiveOf())).toEqual(['da.pdf']);
    const messages = toasts().map((t) => t.message);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('fehlt.pdf');
    expect(messages[0]).not.toContain('da.pdf');
  });

  it("delivers no archive when every file's stored content is missing, and names each", async () => {
    const { attachments } = await store(
      [
        { id: 'att-1', fileName: 'eins.jpg', content: text('1') },
        { id: 'att-2', fileName: 'zwei.pdf', content: text('2') },
      ],
      { 'att-1': 404, 'att-2': 404 },
    );

    await downloadAttachmentsZip('proj-1', attachments, BUNDLE);

    const result = await outcome();
    expect(result === 'not started' || !result.ok).toBe(true);
    const messages = toasts().map((t) => t.message);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('eins.jpg');
    expect(messages[0]).toContain('zwei.pdf');
  });
});

/** The failing file sits in the second request, after the first is in the archive. */
const LATE = ATTACHMENT_CONFIG.bulkDownloadMaxFiles + 2;

async function storeWithFailure(kind: string, failingIndex = LATE) {
  const files: StoredFile[] = Array.from({ length: LATE + 1 }, (_, i) => ({
    id: `att-${i}`,
    fileName: `datei-${i}.pdf`,
    content: text(`content ${i}`),
  }));
  const failing = `att-${failingIndex}`;
  const stored = await store(files, kind === 'storage GET 500' ? { [failing]: 500 } : {});
  const answer = bulkFetchMock.getMockImplementation()!;
  if (kind === 'bulk-download request refused') {
    bulkFetchMock.mockImplementation(async (projectId, ids) =>
      ids.includes(failing)
        ? {
            ok: false,
            error: { code: 'NOT_FOUND', message: 'Nicht gefunden.' },
            category: 'not_found',
            sessionExpired: false,
          }
        : answer(projectId, ids),
    );
  }
  if (kind === 'decrypt fails') {
    bulkFetchMock.mockImplementation(async (projectId, ids) => {
      const res = await answer(projectId, ids);
      if (!res.ok) return res;
      return {
        ok: true,
        data: {
          data: res.data.data.map((e) =>
            e.attachmentId === failing
              ? { ...e, originalDekMaterial: encodeDekMaterial(generateDek()) }
              : e,
          ),
        },
      };
    });
  }
  if (kind === 'network error') {
    const original = stored.fetchSpy.getMockImplementation()!;
    stored.fetchSpy.mockImplementation(async (url, init) => {
      if (String(url).includes(`${failing}.ct`)) throw new TypeError('Failed to fetch');
      return original(url, init);
    });
  }
  return stored;
}

const FAILURES = [
  'storage GET 500',
  'bulk-download request refused',
  'decrypt fails',
  'network error',
];

const neverComplete = async () => {
  const result = await outcome();
  expect(result === 'not started' || !result.ok).toBe(true);
};

describe('downloadAttachmentsZip — a failed download', () => {
  it.each(FAILURES.flatMap((kind) => [LATE, 0].map((at) => [kind, at] as const)))(
    'AC-806: %s at file %i leaves no complete archive and shows a German message',
    async (kind, at) => {
      const { attachments } = await storeWithFailure(kind, at);

      await downloadAttachmentsZip('proj-1', attachments, BUNDLE);

      await neverComplete();
      expect(toasts().map((t) => [t.kind, t.message])).toEqual([
        ['error', STRINGS.attachments.zipDownloadFailed],
      ]);
    },
  );

  it('AC-806: a download the browser does not take over shows the message too', async () => {
    const { attachments } = await store([{ id: 'att-1', fileName: 'a.pdf', content: text('a') }]);
    saveMock.mockRejectedValue(new Error('page is not Service-Worker-controlled'));

    await downloadAttachmentsZip('proj-1', attachments, BUNDLE);

    expect(toasts().map((t) => t.message)).toEqual([STRINGS.attachments.zipDownloadFailed]);
  });

  it('AC-418: a body of unknown format version leaves no complete archive', async () => {
    const dek = generateDek();
    const ciphertext = await encryptBlob(text('x'), dek);
    bulkFetchMock.mockResolvedValue({
      ok: true,
      data: {
        data: [
          {
            attachmentId: 'att-1',
            originalUrl: 'https://storage/att-1.ct',
            originalDekMaterial: encodeDekMaterial(dek),
            wrappedDekVersion: 3,
            ciphertextSizeBytes: ciphertext.byteLength,
          },
        ],
      },
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(ciphertext.slice(0).buffer));

    await downloadAttachmentsZip(
      'proj-1',
      [attachmentOf({ id: 'att-1', fileName: 'x.pdf', content: ciphertext })],
      BUNDLE,
    );

    await neverComplete();
  });

  it('shows no message when the user cancels the download', async () => {
    const files: StoredFile[] = Array.from({ length: LATE }, (_, i) => ({
      id: `att-${i}`,
      fileName: `datei-${i}.pdf`,
      content: text(`content ${i}`),
    }));
    const { attachments } = await store(files);
    saveMock.mockImplementation(async (stream) => {
      const reader = stream.getReader();
      void reader.read().then(() => reader.cancel());
    });

    await downloadAttachmentsZip('proj-1', attachments, BUNDLE);

    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(toasts()).toEqual([]);
  });
});
