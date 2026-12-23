/**
 * attachmentStore — what an upload sends to object storage (AC-401, AC-439), a
 * hide that fails (AC-755), and a cancelled upload (#855). Uploads as the user
 * sees them: `src/ui/detail/__tests__/UploadCta.test.tsx`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import type { ApiResult, AttachmentInitResponse, AttachmentSignResponse } from '@/api/client';
import type { Attachment, AttachmentLabel } from '@/domain/types';
import type { ProcessedUpload } from '@/domain/imagePipeline';
import { useAuthStore } from '@/state/authStore';

type ListResult = ApiResult<{ data: Attachment[] }>;
type InitResult = ApiResult<AttachmentInitResponse>;
type SignResult = ApiResult<AttachmentSignResponse>;
type CompleteResult = ApiResult<Attachment>;
type DeleteResult = ApiResult<null>;

type InitInput = {
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  label: AttachmentLabel;
  hasThumbnail: boolean;
  dekMaterial: string;
  thumbDekMaterial?: string;
  thumbSizeBytes?: number;
};

type SignInput = { contentMd5: string; thumbContentMd5?: string };

const listMock = vi.fn<(projectId: string) => Promise<ListResult>>();
const initMock =
  vi.fn<(projectId: string, input: InitInput, signal?: AbortSignal) => Promise<InitResult>>();
const signMock =
  vi.fn<
    (
      projectId: string,
      attachmentId: string,
      input: SignInput,
      signal?: AbortSignal,
    ) => Promise<SignResult>
  >();
const completeMock = vi.fn<(projectId: string, attachmentId: string) => Promise<CompleteResult>>();
const deleteMock = vi.fn<(projectId: string, attachmentId: string) => Promise<DeleteResult>>();

// Pipeline mock — the real pipeline touches `document.createElement('canvas')`,
// which adds nothing to store-behaviour coverage and confuses failure
// attribution; a passthrough mock keeps the store's orchestration in
// focus.
const runImagePipelineMock =
  vi.fn<(file: File, opts: { hasThumbnail: boolean }) => Promise<ProcessedUpload>>();

vi.mock('@/domain/imagePipeline', async (importActual) => {
  const actual = (await importActual()) as Record<string, unknown>;
  return {
    ...actual,
    runImagePipeline: (...args: Parameters<typeof runImagePipelineMock>) =>
      runImagePipelineMock(...args),
  };
});

vi.mock('@/api/client', async (importActual) => {
  const actual = (await importActual()) as Record<string, unknown>;
  return {
    ...actual,
    attachmentApi: {
      list: (...args: unknown[]) => listMock(...(args as Parameters<typeof listMock>)),
      initUpload: (...args: unknown[]) => initMock(...(args as Parameters<typeof initMock>)),
      signUpload: (...args: unknown[]) => signMock(...(args as Parameters<typeof signMock>)),
      completeUpload: (...args: unknown[]) =>
        completeMock(...(args as Parameters<typeof completeMock>)),
      delete: (...args: unknown[]) => deleteMock(...(args as Parameters<typeof deleteMock>)),
    },
    authApi: {
      login: vi.fn(),
      logout: vi.fn(),
      me: vi.fn().mockResolvedValue({ ok: false }),
      changePassword: vi.fn(),
    },
  };
});

const { useAttachmentStore, __hasPendingFileForTests } = await import('@/state/attachmentStore');
const { useToastStore } = await import('@/state/toastStore');

function ok<T>(data: T): ApiResult<T> {
  return { ok: true, data };
}

/** A version-2 header (ADR-0024 § Self-describing objects), built by hand: u32 BE length, envelope. */
function stubHeader(label: string): Buffer {
  const envelope = Buffer.from(`age-encryption.org/v1\n-> mlkem768x25519 ${label}\n`);
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(envelope.length, 0);
  return Buffer.concat([prefix, envelope]);
}
const ORIGINAL_HEADER = stubHeader('original');
const THUMBNAIL_HEADER = stubHeader('thumbnail');

/** A successful init: the row plus each object's header. */
function initOk(id: string, withThumbnail = false): InitResult {
  return ok({
    attachment: makeAttachment({ id, projectId: 'proj-1' }),
    originalHeader: ORIGINAL_HEADER.toString('base64'),
    ...(withThumbnail ? { thumbnailHeader: THUMBNAIL_HEADER.toString('base64') } : {}),
  });
}

const descriptor = (url: string) => ({ url, headers: {}, expiresAt: '2026-04-23T10:05:00Z' });

function makeAttachment(overrides: Partial<Attachment>): Attachment {
  return {
    id: 'att-1',
    projectId: 'proj-1',
    status: 'ready',
    kind: 'photo',
    label: 'foto',
    fileName: 'photo.jpg',
    mimeType: 'image/jpeg',
    sizeBytes: 1024,
    originalKey: 'attachments/proj-1/att-1/original.jpg',
    thumbKey: 'attachments/proj-1/att-1/thumb.webp',
    hasThumbnail: true,
    hiddenAt: null,
    createdAt: '2026-04-20T10:00:00Z',
    createdBy: { id: 'u-1', displayName: 'Test User' },
    ...overrides,
  };
}

beforeEach(() => {
  listMock.mockReset();
  initMock.mockReset();
  signMock.mockReset();
  // Default: sign answers one descriptor per body it is given.
  signMock.mockImplementation(async (_projectId, _attachmentId, input) =>
    ok({
      originalUpload: descriptor('https://storage/orig'),
      ...(input.thumbContentMd5 ? { thumbnailUpload: descriptor('https://storage/thumb') } : {}),
    }),
  );
  completeMock.mockReset();
  deleteMock.mockReset();
  runImagePipelineMock.mockReset();
  // Default: passthrough — echo the input file's bytes. Tests that want
  // to observe re-encoding override per-call with `mockImplementationOnce`.
  runImagePipelineMock.mockImplementation(async (file) => ({
    original: file,
    thumbnail: null,
    mimeType: file.type,
    sizeBytes: file.size,
  }));
  useAttachmentStore.setState({
    byProject: {},
    pendingUploads: {},
  });
  useToastStore.setState({ toasts: [] });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('attachmentStore — upload encrypts every object (AC-401, AC-439)', () => {
  it('PUTs each object as its header, then AES-256-GCM ciphertext under its own key', async () => {
    const original = crypto.randomBytes(256);
    const thumbnail = crypto.randomBytes(64);
    runImagePipelineMock.mockImplementationOnce(async () => ({
      original: new Blob([original], { type: 'image/jpeg' }),
      thumbnail: new Blob([thumbnail], { type: 'image/webp' }),
      mimeType: 'image/jpeg',
      sizeBytes: original.length,
    }));
    initMock.mockResolvedValueOnce(initOk('att-enc', true));
    completeMock.mockResolvedValueOnce(ok(makeAttachment({ id: 'att-enc', projectId: 'proj-1' })));
    listMock.mockResolvedValue(ok({ data: [] }));
    const bodies = new Map<string, Buffer>();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      bodies.set(String(url), Buffer.from(await (init!.body as Blob).arrayBuffer()));
      return new Response(null, { status: 204 });
    });

    const file = new File([original], 'photo.jpg', { type: 'image/jpeg' });
    await useAttachmentStore.getState().uploadFile('proj-1', file, {
      label: 'foto',
      hasThumbnail: true,
    });

    const [, sent] = initMock.mock.calls[0]!;
    expect(sent).toMatchObject({ sizeBytes: original.length, thumbSizeBytes: thumbnail.length });
    const dek = Buffer.from(sent.dekMaterial, 'base64');
    const thumbDek = Buffer.from(sent.thumbDekMaterial!, 'base64');
    const decrypt = (ct: Buffer, key: Buffer): Buffer => {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, ct.subarray(0, 12));
      decipher.setAuthTag(ct.subarray(ct.length - 16));
      return Buffer.concat([decipher.update(ct.subarray(12, ct.length - 16)), decipher.final()]);
    };
    const putOriginal = bodies.get('https://storage/orig')!;
    const putThumb = bodies.get('https://storage/thumb')!;

    // Each body starts with the header init returned for it.
    expect(putOriginal.subarray(0, ORIGINAL_HEADER.length).equals(ORIGINAL_HEADER)).toBe(true);
    expect(putThumb.subarray(0, THUMBNAIL_HEADER.length).equals(THUMBNAIL_HEADER)).toBe(true);
    // sign was given the MD5 of exactly the bytes PUT.
    const md5 = (b: Buffer) => crypto.createHash('md5').update(b).digest('base64');
    expect(signMock).toHaveBeenCalledWith(
      'proj-1',
      'att-enc',
      { contentMd5: md5(putOriginal), thumbContentMd5: md5(putThumb) },
      expect.anything(),
    );

    expect(dek.equals(thumbDek)).toBe(false);
    expect(putOriginal.includes(original)).toBe(false);
    expect(putThumb.includes(thumbnail)).toBe(false);
    expect(decrypt(putOriginal.subarray(ORIGINAL_HEADER.length), dek).equals(original)).toBe(true);
    expect(decrypt(putThumb.subarray(THUMBNAIL_HEADER.length), thumbDek).equals(thumbnail)).toBe(
      true,
    );
  });

  it('AC-401: encrypts every object of every upload with its own key', async () => {
    runImagePipelineMock.mockImplementation(async (file) => ({
      original: file,
      thumbnail: new Blob(['thumbnail'], { type: 'image/webp' }),
      mimeType: file.type,
      sizeBytes: file.size,
    }));
    initMock.mockResolvedValue({
      ok: false,
      error: { code: 'SERVER_ERROR', message: 'stop' },
      category: 'server_error',
      sessionExpired: false,
    });

    for (const name of ['dach.jpg', 'keller.jpg']) {
      await useAttachmentStore
        .getState()
        .uploadFile('proj-1', new File(['content'], name, { type: 'image/jpeg' }), {
          label: 'foto',
          hasThumbnail: true,
        });
    }

    const keys = initMock.mock.calls.flatMap(([, i]) => [i.dekMaterial, i.thumbDekMaterial]);
    expect(keys).toHaveLength(4);
    expect(new Set(keys).size).toBe(4);
  });
});

describe('attachmentStore — hideAttachment optimistic-with-rollback', () => {
  // Seed the live list with two rows so each test can assert that the
  // target row leaves on optimistic success and re-enters on rollback,
  // without reading order from a single-element list (which would mask
  // a future bug that swaps the splice for a `slice(1)`).
  function seedLive(): void {
    useAttachmentStore.setState({
      byProject: {
        'proj-1': [
          makeAttachment({ id: 'att-keep', fileName: 'keep.jpg' }),
          makeAttachment({ id: 'att-doomed', fileName: 'doomed.jpg' }),
        ],
      },
    });
  }

  it('removes the target row from byProject on success', async () => {
    seedLive();
    deleteMock.mockResolvedValueOnce(ok(null));

    await useAttachmentStore.getState().hideAttachment('proj-1', 'att-doomed');

    const state = useAttachmentStore.getState();
    expect(state.byProject['proj-1']?.map((a) => a.id)).toEqual(['att-keep']);
  });

  it('AC-755: rolls back the optimistic removal and shows the server message on a server error', async () => {
    seedLive();
    deleteMock.mockResolvedValueOnce({
      ok: false,
      error: { code: 'SERVER_ERROR', message: 'Ein interner Fehler ist aufgetreten.' },
      category: 'server_error',
      sessionExpired: false,
    });

    await useAttachmentStore.getState().hideAttachment('proj-1', 'att-doomed');

    const state = useAttachmentStore.getState();
    expect(state.byProject['proj-1']?.map((a) => a.id)).toEqual(['att-keep', 'att-doomed']);
    expect(useToastStore.getState().toasts.map((t) => [t.kind, t.message])).toEqual([
      ['error', 'Ein interner Fehler ist aufgetreten.'],
    ]);
  });

  it('AC-755: rolls back the optimistic removal and shows the canonical message on a network throw', async () => {
    seedLive();
    deleteMock.mockRejectedValueOnce(new Error('fetch failed'));

    await useAttachmentStore.getState().hideAttachment('proj-1', 'att-doomed');

    const state = useAttachmentStore.getState();
    expect(state.byProject['proj-1']?.map((a) => a.id)).toEqual(['att-keep', 'att-doomed']);
    expect(useToastStore.getState().toasts.map((t) => [t.kind, t.message])).toEqual([
      ['error', 'Änderung fehlgeschlagen. Bitte erneut versuchen.'],
    ]);
  });

  it('rolls back AND fires handleSessionExpired without an error toast on session expiry', async () => {
    // Regression test for the bug fixed in this commit: the
    // session-expired branch used to call handleSessionExpired() WITHOUT
    // rolling back the optimistic removal, leaving an inconsistent UI
    // (row missing locally while the server still has it) the user
    // would discover after re-login. Both effects are now asserted.
    seedLive();
    const bounce = vi.fn();
    useAuthStore.setState({ handleSessionExpired: bounce });
    deleteMock.mockResolvedValueOnce({
      ok: false,
      error: { code: 'SESSION_EXPIRED', message: 'Sitzung abgelaufen.' },
      category: 'authentication',
      sessionExpired: true,
    });

    await useAttachmentStore.getState().hideAttachment('proj-1', 'att-doomed');

    const state = useAttachmentStore.getState();
    expect(state.byProject['proj-1']?.map((a) => a.id)).toEqual(['att-keep', 'att-doomed']);
    expect(useToastStore.getState().toasts).toEqual([]);
    expect(bounce).toHaveBeenCalledTimes(1);
  });

  it('prepends the optimistic hidden row to hiddenByProject so Papierkorb renders without a refetch', async () => {
    // Regression for the bug where hide only mutated `byProject`. The
    // page-level eager prefetch populates `hiddenByProject[projectId]`
    // with `[]` on owner / office sessions, and Papierkorb's mount-
    // time fetch is skipped when items !== undefined — so a one-sided
    // hide left Papierkorb showing "Keine gelöschten Dateien" until a
    // page reload.
    seedLive();
    useAttachmentStore.setState({
      hiddenByProject: {
        'proj-1': [makeAttachment({ id: 'att-other', fileName: 'other.jpg', status: 'hidden' })],
      },
    });
    deleteMock.mockResolvedValueOnce(ok(null));

    await useAttachmentStore.getState().hideAttachment('proj-1', 'att-doomed');

    const trash = useAttachmentStore.getState().hiddenByProject['proj-1'];
    // Just-hidden row sits at the head of the list — matches the
    // server's `ORDER BY hidden_at DESC` ordering for trash listings.
    expect(trash?.map((a) => a.id)).toEqual(['att-doomed', 'att-other']);
    expect(trash?.[0]?.status).toBe('hidden');
    expect(trash?.[0]?.hiddenAt).toBeTruthy();
  });

  it('rolls back the optimistic Papierkorb add on a server-error hide', async () => {
    seedLive();
    const priorTrash = [
      makeAttachment({ id: 'att-other', fileName: 'other.jpg', status: 'hidden' }),
    ];
    useAttachmentStore.setState({ hiddenByProject: { 'proj-1': priorTrash } });
    deleteMock.mockResolvedValueOnce({
      ok: false,
      error: { code: 'SERVER_ERROR', message: 'fail' },
      category: 'server_error',
      sessionExpired: false,
    });

    await useAttachmentStore.getState().hideAttachment('proj-1', 'att-doomed');

    const trash = useAttachmentStore.getState().hiddenByProject['proj-1'];
    expect(trash?.map((a) => a.id)).toEqual(['att-other']);
  });
});

/**
 * Deferred-promise helper — lets a test hold a mock call open at a chosen
 * point in the orchestrator, so the surrounding orchestration can be
 * observed (cancelled, retried, etc.) mid-flight. Preferred over timer
 * hacks because it produces deterministic tests.
 */
function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('attachmentStore — cancellation', () => {
  it('a cancel during the image pipeline frees the file once the pipeline resolves (#855)', async () => {
    const pipeline = deferred<ProcessedUpload>();
    runImagePipelineMock.mockImplementationOnce(() => pipeline.promise);

    const file = new File([new Uint8Array([1, 2, 3])], 'photo.jpg', { type: 'image/jpeg' });
    const uploadPromise = useAttachmentStore
      .getState()
      .uploadFile('proj-1', file, { label: 'foto', hasThumbnail: false });
    await vi.waitFor(() => expect(runImagePipelineMock).toHaveBeenCalled());
    const clientId = Object.keys(useAttachmentStore.getState().pendingUploads)[0]!;

    useAttachmentStore.getState().cancelUpload(clientId);
    pipeline.resolve({
      original: file,
      thumbnail: null,
      mimeType: file.type,
      sizeBytes: file.size,
    });
    await uploadPromise;

    expect(__hasPendingFileForTests(clientId)).toBe(false);
    expect(initMock).not.toHaveBeenCalled();
  });

  it('cancelUpload aborts the in-flight transport and drops the pending row', async () => {
    // Hold `initUpload` open so the orchestrator is mid-flight when we
    // fire `cancelUpload`. Capture the `AbortSignal` passed by the store
    // so we can assert `abort()` landed on it.
    const init = deferred<InitResult>();
    let capturedSignal: AbortSignal | undefined;
    initMock.mockImplementation(async (_projectId, _input, signal) => {
      capturedSignal = signal;
      return init.promise;
    });

    const file = new File([new Uint8Array([1, 2, 3])], 'photo.jpg', { type: 'image/jpeg' });
    const uploadPromise = useAttachmentStore
      .getState()
      .uploadFile('proj-1', file, { label: 'foto', hasThumbnail: false });

    // Wait until the orchestrator has run pipeline + MD5 and reached
    // the init call so `capturedSignal` is set.
    await vi.waitFor(() => expect(initMock).toHaveBeenCalled());

    const clientId = Object.keys(useAttachmentStore.getState().pendingUploads)[0];
    expect(clientId).toBeDefined();
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal!.aborted).toBe(false);

    useAttachmentStore.getState().cancelUpload(clientId!);

    expect(capturedSignal!.aborted).toBe(true);
    // Pending row is dropped immediately so the UI reflects the cancel
    // without waiting for the transport to finish unwinding.
    expect(useAttachmentStore.getState().pendingUploads[clientId!]).toBeUndefined();

    // Release the hanging init so vitest doesn't hold an open promise.
    init.resolve({
      ok: false,
      error: { code: 'SERVER_ERROR', message: 'late' },
      category: 'server_error',
      sessionExpired: false,
    });
    await uploadPromise;
  });
});
