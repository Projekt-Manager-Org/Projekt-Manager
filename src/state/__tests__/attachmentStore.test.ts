/**
 * attachmentStore — state-shape + action-behavior tests.
 *
 * Covers the store contract the project-detail page depends on:
 *   - `byProject` caches the list keyed by project id.
 *   - `pendingUploads` is keyed by a stable client-generated id so the
 *     UI can render per-row progress and retry without waiting for a
 *     server-assigned attachmentId.
 *   - `error` captures the last mutation error in the German canonical
 *     form (or the server-supplied German message when present), cleared
 *     by `clearError`.
 *   - AC-401: every object the upload PUTs is ciphertext, each under its
 *     own key.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import type {
  ApiResult,
  AttachmentInitResponse,
  AttachmentSignResponse,
  AttachmentDownloadUrlResponse,
  BulkFetchResponse,
} from '@/api/client';
import type { Attachment, AttachmentLabel } from '@/domain/types';
import type { ProcessedUpload } from '@/domain/imagePipeline';
import { ATTACHMENT_CONFIG } from '@/config/attachmentConfig';
import { STRINGS } from '@/config/strings';
import { useAuthStore } from '@/state/authStore';

type ListResult = ApiResult<{ data: Attachment[] }>;
type InitResult = ApiResult<AttachmentInitResponse>;
type SignResult = ApiResult<AttachmentSignResponse>;
type CompleteResult = ApiResult<Attachment>;
type DownloadUrlResult = ApiResult<AttachmentDownloadUrlResponse>;
type BulkFetchResult = ApiResult<BulkFetchResponse>;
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
const downloadUrlMock =
  vi.fn<
    (
      projectId: string,
      attachmentId: string,
      variant: 'original' | 'thumbnail',
    ) => Promise<DownloadUrlResult>
  >();
const bulkFetchMock =
  vi.fn<(projectId: string, attachmentIds: string[]) => Promise<BulkFetchResult>>();

// Pipeline mock — observable so the retry-cache test can assert the
// canvas-heavy work runs at most once across a failed-then-retried
// upload. The real pipeline touches `document.createElement('canvas')`,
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
      downloadUrl: (...args: unknown[]) =>
        downloadUrlMock(...(args as Parameters<typeof downloadUrlMock>)),
      bulkFetch: (...args: unknown[]) =>
        bulkFetchMock(...(args as Parameters<typeof bulkFetchMock>)),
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
  downloadUrlMock.mockReset();
  bulkFetchMock.mockReset();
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
    error: null,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('attachmentStore — per-project list cache', () => {
  it('populates byProject[projectId] after a successful list fetch', async () => {
    const rows = [
      makeAttachment({ id: 'a1', projectId: 'proj-1', fileName: 'one.jpg' }),
      makeAttachment({ id: 'a2', projectId: 'proj-1', fileName: 'two.pdf', kind: 'binary' }),
    ];
    listMock.mockResolvedValue(ok({ data: rows }));

    await useAttachmentStore.getState().fetchForProject('proj-1');

    const cached = useAttachmentStore.getState().byProject['proj-1'];
    expect(cached).toBeDefined();
    expect(cached).toHaveLength(2);
    expect(cached?.map((a) => a.id)).toEqual(['a1', 'a2']);
  });

  it('isolates caches per project — fetching one does not clobber another', async () => {
    listMock.mockImplementation(async (projectId: unknown) => {
      if (projectId === 'proj-1') return ok({ data: [makeAttachment({ id: 'a1' })] });
      if (projectId === 'proj-2') return ok({ data: [makeAttachment({ id: 'b1' })] });
      return ok({ data: [] });
    });

    await useAttachmentStore.getState().fetchForProject('proj-1');
    await useAttachmentStore.getState().fetchForProject('proj-2');

    const state = useAttachmentStore.getState();
    expect(state.byProject['proj-1']?.map((a) => a.id)).toEqual(['a1']);
    expect(state.byProject['proj-2']?.map((a) => a.id)).toEqual(['b1']);
  });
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
});

describe('attachmentStore — pending uploads keyed by client id', () => {
  it('records an initializing entry the moment uploadFile is invoked', async () => {
    // Hold init open so we can observe the initializing state before
    // the flow progresses.
    let resolveInit!: (value: InitResult) => void;
    initMock.mockImplementation(
      () =>
        new Promise<InitResult>((resolve) => {
          resolveInit = resolve;
        }),
    );

    const file = new File([new Uint8Array([1, 2, 3])], 'photo.jpg', { type: 'image/jpeg' });
    void useAttachmentStore
      .getState()
      .uploadFile('proj-1', file, { label: 'foto', hasThumbnail: true });

    // Wait until the orchestrator has run pipeline + MD5 + reached
    // init. The pending row is written synchronously before runUpload
    // begins, but `resolveInit` is only assigned once the mock fires.
    await vi.waitFor(() => expect(initMock).toHaveBeenCalled());

    const pending = Object.values(useAttachmentStore.getState().pendingUploads);
    expect(pending).toHaveLength(1);
    expect(pending[0].projectId).toBe('proj-1');
    expect(pending[0].fileName).toBe('photo.jpg');
    expect(pending[0].status).toBe('initializing');
    expect(pending[0].attachmentId).toBeNull();
    // The key is the client-generated id — it must be stable and match
    // the entry's own clientId.
    const [key] = Object.keys(useAttachmentStore.getState().pendingUploads);
    expect(key).toBe(pending[0].clientId);

    // Release the hanging promise so the test runner doesn't hold it.
    resolveInit({
      ok: false,
      error: { code: 'SERVER_ERROR', message: 'stop' },
      category: 'server_error',
      sessionExpired: false,
    });
  });

  it('removes a pending entry when the user dismisses it', async () => {
    useAttachmentStore.setState({
      pendingUploads: {
        'client-1': {
          clientId: 'client-1',
          projectId: 'proj-1',
          fileName: 'broken.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: 10,
          label: 'foto',
          status: 'failed',
          attachmentId: null,
          errorMessage: 'Netzwerkfehler.',
        },
      },
    });

    useAttachmentStore.getState().dismissUpload('client-1');

    expect(useAttachmentStore.getState().pendingUploads['client-1']).toBeUndefined();
  });
});

describe('attachmentStore — error state', () => {
  it('sets error to the server-supplied German message on failed list', async () => {
    listMock.mockResolvedValue({
      ok: false,
      error: { code: 'SERVER_ERROR', message: 'Ein interner Fehler ist aufgetreten.' },
      category: 'server_error',
      sessionExpired: false,
    });

    await useAttachmentStore.getState().fetchForProject('proj-1');

    expect(useAttachmentStore.getState().error).toBe('Ein interner Fehler ist aufgetreten.');
  });

  it('falls back to the canonical German mutation-failed message on network rejection', async () => {
    listMock.mockRejectedValue(new Error('fetch failed'));

    await useAttachmentStore.getState().fetchForProject('proj-1');

    expect(useAttachmentStore.getState().error).toBe(
      'Änderung fehlgeschlagen. Bitte erneut versuchen.',
    );
  });

  it('clearError resets the error slot to null without touching caches', async () => {
    useAttachmentStore.setState({
      byProject: { 'proj-1': [makeAttachment({})] },
      error: 'Netzwerkfehler. Bitte Verbindung überprüfen.',
    });

    useAttachmentStore.getState().clearError();

    const state = useAttachmentStore.getState();
    expect(state.error).toBeNull();
    expect(state.byProject['proj-1']).toHaveLength(1);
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
      error: null,
    });
  }

  it('removes the target row from byProject on success and clears any prior error', async () => {
    // Seed `error` to a sentinel so a regression that drops the
    // `set({ error: null })` on success would leave the sentinel
    // visible — without this seed the assertion would pass even on
    // such a regression because beforeEach already null-initialises.
    seedLive();
    useAttachmentStore.setState({ error: 'stale prior banner' });
    deleteMock.mockResolvedValueOnce(ok(null));

    await useAttachmentStore.getState().hideAttachment('proj-1', 'att-doomed');

    const state = useAttachmentStore.getState();
    expect(state.byProject['proj-1']?.map((a) => a.id)).toEqual(['att-keep']);
    expect(state.error).toBeNull();
  });

  it('rolls back the optimistic removal and surfaces the server message on a server error', async () => {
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
    expect(state.error).toBe('Ein interner Fehler ist aufgetreten.');
  });

  it('rolls back the optimistic removal and surfaces the canonical message on a network throw', async () => {
    seedLive();
    deleteMock.mockRejectedValueOnce(new Error('fetch failed'));

    await useAttachmentStore.getState().hideAttachment('proj-1', 'att-doomed');

    const state = useAttachmentStore.getState();
    expect(state.byProject['proj-1']?.map((a) => a.id)).toEqual(['att-keep', 'att-doomed']);
    expect(state.error).toBe('Änderung fehlgeschlagen. Bitte erneut versuchen.');
  });

  it('rolls back AND fires handleSessionExpired without setting an error on session expiry', async () => {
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
    expect(state.error).toBeNull();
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

describe('attachmentStore — a failed storage transfer names its cause (AC-225)', () => {
  async function uploadWithPut(put: () => Promise<Response>): Promise<string | null> {
    initMock.mockResolvedValueOnce(initOk('att-put'));
    vi.spyOn(globalThis, 'fetch').mockImplementation(put);
    const file = new File([new Uint8Array([1, 2, 3])], 'plan.pdf', { type: 'application/pdf' });
    await useAttachmentStore
      .getState()
      .uploadFile('proj-1', file, { label: 'sonstiges', hasThumbnail: false });
    const [pending] = Object.values(useAttachmentStore.getState().pendingUploads);
    return pending?.status === 'failed' ? pending.errorMessage : null;
  }

  it('a refused PUT reads as a failed transfer', async () => {
    expect(await uploadWithPut(async () => new Response(null, { status: 503 }))).toBe(
      STRINGS.attachments.uploadTransferFailed,
    );
  });

  it('a PUT that never reaches storage reads as a network error', async () => {
    expect(
      await uploadWithPut(async () => {
        throw new TypeError('Failed to fetch');
      }),
    ).toBe(STRINGS.errors.networkError);
  });
});

describe('attachmentStore — retry and download URL plumbing', () => {
  it('retryUpload re-runs init for the retained client id (no caching of failure, AC-225)', async () => {
    // Drive a real upload through the store so the internal file map is
    // populated — retryUpload depends on it per the store's contract.
    initMock.mockResolvedValue({
      ok: false,
      error: { code: 'SERVER_ERROR', message: 'stop' },
      category: 'server_error',
      sessionExpired: false,
    });

    const file = new File([new Uint8Array([1, 2, 3])], 'photo.jpg', {
      type: 'image/jpeg',
    });
    await useAttachmentStore.getState().uploadFile('proj-1', file, {
      label: 'foto',
      hasThumbnail: true,
    });

    const clientId = Object.keys(useAttachmentStore.getState().pendingUploads)[0];
    expect(clientId).toBeDefined();
    expect(initMock).toHaveBeenCalledTimes(1);

    await useAttachmentStore.getState().retryUpload(clientId!);

    // init must fire again — no silent caching of the prior failure.
    expect(initMock).toHaveBeenCalledTimes(2);
  });

  it('retry reuses the cached pipeline output so the canvas work runs exactly once', async () => {
    // The store caches the ProcessedUpload on `FILES_BY_CLIENT_ID` after
    // a first successful pipeline run so a network-level failure at init
    // / POST / complete does NOT force a re-encode on retry. Force `init`
    // to fail on both attempts; assert the pipeline mock fires only once.
    initMock.mockResolvedValue({
      ok: false,
      error: { code: 'SERVER_ERROR', message: 'server busy' },
      category: 'server_error',
      sessionExpired: false,
    });

    const file = new File([new Uint8Array([1, 2, 3])], 'photo.jpg', {
      type: 'image/jpeg',
    });
    await useAttachmentStore.getState().uploadFile('proj-1', file, {
      label: 'foto',
      hasThumbnail: true,
    });

    const clientId = Object.keys(useAttachmentStore.getState().pendingUploads)[0];
    expect(clientId).toBeDefined();
    expect(runImagePipelineMock).toHaveBeenCalledTimes(1);

    await useAttachmentStore.getState().retryUpload(clientId!);

    // Pipeline stays at one invocation across both attempts — the second
    // run pulls the cached `ProcessedUpload` from the side-map.
    expect(runImagePipelineMock).toHaveBeenCalledTimes(1);
    // Init did fire twice — the retry actually ran, it just skipped the
    // expensive pipeline step.
    expect(initMock).toHaveBeenCalledTimes(2);
  });

  it('requestDownloadUrl returns { url, dekMaterial } on success and null on failure', async () => {
    // ADR-0024 — the download-url surface returns the
    // presigned-GET URL plus the unwrapped DEK so the SW decrypt handler
    // can fetch + decrypt with one round-trip per blob. The state layer
    // forwards both fields verbatim; consuming the DEK is the SW's job.
    const dekMaterial = 'A'.repeat(44); // base64 of 32 bytes (typical sample)
    downloadUrlMock.mockResolvedValueOnce(
      ok({
        url: 'https://storage/thumb',
        expiresAt: '2026-04-20T10:05:00Z',
        dekMaterial,
        wrappedDekVersion: 2,
      }),
    );
    const okResult = await useAttachmentStore
      .getState()
      .requestDownloadUrl('proj-1', 'att-1', 'thumbnail');
    expect(okResult).toEqual({ url: 'https://storage/thumb', dekMaterial });

    downloadUrlMock.mockResolvedValueOnce({
      ok: false,
      error: { code: 'NOT_FOUND', message: 'Datei nicht gefunden.' },
      category: 'not_found',
      sessionExpired: false,
    });
    const fail = await useAttachmentStore
      .getState()
      .requestDownloadUrl('proj-1', 'att-1', 'original');
    expect(fail).toBeNull();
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

  it('cancelUploadsForProject aborts only the target project, leaves others untouched', async () => {
    // Three in-flight uploads: two on proj-A, one on proj-B. Hold every
    // `initUpload` open so they all sit at the init step when cancel fires.
    const deferredByOrder: Array<{
      promise: Promise<InitResult>;
      resolve: (v: InitResult) => void;
    }> = [deferred<InitResult>(), deferred<InitResult>(), deferred<InitResult>()];
    const signalsByProject: Record<string, AbortSignal[]> = { 'proj-A': [], 'proj-B': [] };

    let callIndex = 0;
    initMock.mockImplementation(async (projectId, _input, signal) => {
      if (projectId === 'proj-A' || projectId === 'proj-B') {
        signalsByProject[projectId].push(signal!);
      }
      const d = deferredByOrder[callIndex];
      callIndex += 1;
      return d.promise;
    });

    const files = [
      new File([new Uint8Array([1])], 'a1.jpg', { type: 'image/jpeg' }),
      new File([new Uint8Array([2])], 'a2.jpg', { type: 'image/jpeg' }),
      new File([new Uint8Array([3])], 'b1.jpg', { type: 'image/jpeg' }),
    ];
    const pending = [
      useAttachmentStore
        .getState()
        .uploadFile('proj-A', files[0], { label: 'foto', hasThumbnail: false }),
      useAttachmentStore
        .getState()
        .uploadFile('proj-A', files[1], { label: 'foto', hasThumbnail: false }),
      useAttachmentStore
        .getState()
        .uploadFile('proj-B', files[2], { label: 'foto', hasThumbnail: false }),
    ];

    // Let the three orchestrators advance to the init step. MD5
    // computation runs before init now, so `vi.waitFor` is more robust
    // than counting microtask flushes.
    await vi.waitFor(() => {
      expect(signalsByProject['proj-A']).toHaveLength(2);
      expect(signalsByProject['proj-B']).toHaveLength(1);
    });

    useAttachmentStore.getState().cancelUploadsForProject('proj-A');

    // Every proj-A transport is cancelled.
    for (const s of signalsByProject['proj-A']) expect(s.aborted).toBe(true);
    // proj-B is not touched.
    expect(signalsByProject['proj-B'][0].aborted).toBe(false);

    // Pending rows for proj-A are gone; proj-B's row is still in the map.
    const remaining = Object.values(useAttachmentStore.getState().pendingUploads);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].projectId).toBe('proj-B');

    // Release all hanging inits so the uploads finish cleanly.
    for (const d of deferredByOrder) {
      d.resolve({
        ok: false,
        error: { code: 'SERVER_ERROR', message: 'late' },
        category: 'server_error',
        sessionExpired: false,
      });
    }
    await Promise.all(pending);
  });
});

describe('attachmentStore — image processing failures and stale-row sweep', () => {
  it('emits a structured console diagnostic when an upload fails (developer triage)', async () => {
    // The user-facing toast / banner is intentionally generic, but a
    // developer triaging an upload failure must see WHICH stage tripped
    // and the underlying server error. Without this hook every failure
    // surfaces as opaque "Bildbearbeitung fehlgeschlagen" or "Änderung
    // fehlgeschlagen", and the developer has nothing to grep for in the
    // browser console.
    initMock.mockResolvedValueOnce({
      ok: false,
      error: { code: 'SERVER_ERROR', message: 'init exploded' },
      category: 'server_error',
      sessionExpired: false,
    });

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const file = new File([new Uint8Array([1, 2, 3])], 'photo.jpg', { type: 'image/jpeg' });
    await useAttachmentStore.getState().uploadFile('proj-1', file, {
      label: 'foto',
      hasThumbnail: false,
    });

    expect(warn).toHaveBeenCalledWith(
      '[upload] failed',
      expect.objectContaining({
        fileName: 'photo.jpg',
        mimeType: 'image/jpeg',
        stage: 'init',
        userMessage: 'init exploded',
        details: expect.objectContaining({ code: 'SERVER_ERROR' }),
      }),
    );
  });

  it('marks the upload failed with uploadImageProcessingFailed when the pipeline throws the tagged error', async () => {
    // The pipeline surfaces a distinct IMAGE_PROCESSING_FAILED tag for
    // compression crashes (canvas OOM, worker crash, decoder bug) so
    // they can be diagnosed separately from size-cap failures. The
    // store must map it to the German "Bildbearbeitung fehlgeschlagen"
    // message — collapsing it into mutationFailed would hide the
    // specific cause from the user and from log triage.
    runImagePipelineMock.mockImplementationOnce(async () => {
      throw new Error('IMAGE_PROCESSING_FAILED');
    });

    const file = new File([new Uint8Array([1, 2, 3])], 'photo.jpg', { type: 'image/jpeg' });
    await useAttachmentStore.getState().uploadFile('proj-1', file, {
      label: 'foto',
      hasThumbnail: true,
    });

    const rows = Object.values(useAttachmentStore.getState().pendingUploads);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('failed');
    expect(rows[0].errorMessage).toBe('Bildbearbeitung fehlgeschlagen.');
    // init must never have fired — the pipeline threw before the server
    // round-trip, so no phantom attachment rows are created.
    expect(initMock).not.toHaveBeenCalled();
  });

  it('AC-405: blocks a photo over the per-file cap after re-encoding before init', async () => {
    const original = new Blob([new Uint8Array(ATTACHMENT_CONFIG.perFileCapBytes + 1)]);
    runImagePipelineMock.mockResolvedValueOnce({
      original,
      thumbnail: null,
      mimeType: 'image/jpeg',
      sizeBytes: original.size,
    });

    const file = new File([new Uint8Array([1, 2, 3])], 'photo.jpg', { type: 'image/jpeg' });
    await useAttachmentStore.getState().uploadFile('proj-1', file, {
      label: 'foto',
      hasThumbnail: true,
    });

    const rows = Object.values(useAttachmentStore.getState().pendingUploads);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('failed');
    expect(rows[0].errorMessage).toBe(STRINGS.attachments.uploadFileTooLarge);
    expect(initMock).not.toHaveBeenCalled();
  });

  it('AC-404: re-encodes a photo whatever its picked size (#1175)', async () => {
    const original = new Blob([new Uint8Array(512)], { type: 'image/jpeg' });
    runImagePipelineMock.mockResolvedValueOnce({
      original,
      thumbnail: null,
      mimeType: 'image/jpeg',
      sizeBytes: original.size,
    });
    initMock.mockResolvedValueOnce({
      ok: false,
      error: { code: 'SERVER_ERROR', message: 'stop' },
      category: 'server_error',
      sessionExpired: false,
    });

    // `size` stubbed: a real 1 GB buffer would exhaust the test heap.
    const file = new File([new Uint8Array([1, 2, 3])], 'photo.jpg', { type: 'image/jpeg' });
    Object.defineProperty(file, 'size', { value: 1024 ** 3 });
    await useAttachmentStore.getState().uploadFile('proj-1', file, {
      label: 'foto',
      hasThumbnail: false,
    });

    expect(runImagePipelineMock).toHaveBeenCalledWith(file, { hasThumbnail: false });
    expect(initMock).toHaveBeenCalledWith(
      'proj-1',
      expect.objectContaining({ sizeBytes: original.size }),
      expect.anything(),
    );
  });

  it('a successful upload leaves the other failed rows in place (AC-225)', async () => {
    // Each failed file keeps its row until the user retries or dismisses
    // it; a success on another file must not hide that it never landed.
    useAttachmentStore.setState({
      pendingUploads: {
        'stale-1': {
          clientId: 'stale-1',
          projectId: 'proj-1',
          fileName: 'huge.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: 10,
          label: 'foto',
          status: 'failed',
          attachmentId: null,
          errorMessage: 'Datei zu groß.',
        },
      },
    });

    // Drive a real success through the full orchestrator: init → POST
    // original → complete. postPresignedForm is stubbed via fetch so
    // the store sees a 2xx and completes cleanly.
    initMock.mockResolvedValueOnce(initOk('att-new'));
    completeMock.mockResolvedValueOnce(ok(makeAttachment({ id: 'att-new', projectId: 'proj-1' })));
    listMock.mockResolvedValueOnce(ok({ data: [] }));
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 204 }));

    const file = new File([new Uint8Array([1, 2, 3])], 'good.jpg', { type: 'image/jpeg' });
    await useAttachmentStore.getState().uploadFile('proj-1', file, {
      label: 'foto',
      hasThumbnail: false,
    });

    // Success removes its own row only.
    expect(Object.keys(useAttachmentStore.getState().pendingUploads)).toEqual(['stale-1']);

    fetchSpy.mockRestore();
  });
});

/**
 * Bulk-zip flow (ADR-0024 §"Bulk download" / AC-433, AC-434).
 *
 * The state layer's `requestBulkZipBlob`:
 *   1. calls `attachmentApi.bulkFetch` to get a per-blob descriptor list
 *      (presigned-GET URL + unwrapped DEK + ciphertext size, ordered),
 *   2. fetches each ciphertext via `fetch`,
 *   3. AES-256-GCM-decrypts using the per-blob DEK,
 *   4. feeds the decrypted bytes into `client-zip`'s streaming generator
 *      under names distinct within the archive, ignoring case,
 *   5. returns the assembled zip as a `Blob`.
 *
 * These tests verify the wire-shape mapping, the fetch+decrypt sequence,
 * order preservation, entry names distinct ignoring case, the cap-breach
 * passthrough, and the decrypt-failure surface. The crypto helpers run for real against
 * Node 22's `globalThis.crypto` — the round-trip is the only honest way
 * to assert decrypt actually decrypted.
 */
describe('attachmentStore — requestBulkZipBlob', () => {
  // Lazy import to keep the bulk-fetch tests cheap when unrelated tests run.
  // The helpers don't run on every test in this file, only this block.
  async function getCryptoHelpers(): Promise<{
    generateDek: () => Uint8Array;
    encryptBlob: (plaintext: Uint8Array, dek: Uint8Array) => Promise<Uint8Array>;
    encodeDekMaterial: (dek: Uint8Array) => string;
  }> {
    const mod = await import('@/domain/clientEncryption');
    return {
      generateDek: mod.generateDek,
      encryptBlob: mod.encryptBlob,
      encodeDekMaterial: mod.encodeDekMaterial,
    };
  }

  it('happy path: bulk-fetch → fetch ciphertext → decrypt → return zip blob', async () => {
    const { generateDek, encryptBlob, encodeDekMaterial } = await getCryptoHelpers();

    const dek = generateDek();
    const plaintext = new TextEncoder().encode('hello world');
    const ciphertext = await encryptBlob(plaintext, dek);
    const dekMaterial = encodeDekMaterial(dek);

    // Seed the live cache so the action picks up the row's fileName for
    // the zip entry — falls back to attachmentId otherwise (covered in
    // the order-preservation test below).
    useAttachmentStore.setState({
      byProject: {
        'proj-1': [
          makeAttachment({
            id: 'att-A',
            fileName: 'hello.txt',
            kind: 'binary',
            mimeType: 'text/plain',
          }),
        ],
      },
    });

    bulkFetchMock.mockResolvedValueOnce(
      ok({
        data: [
          {
            attachmentId: 'att-A',
            originalUrl: 'https://storage/att-A.ct',
            originalDekMaterial: dekMaterial,
            wrappedDekVersion: 1,
            ciphertextSizeBytes: ciphertext.byteLength,
          },
        ],
      }),
    );

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (typeof url === 'string' && url.includes('att-A.ct')) {
        return new Response(ciphertext.slice(0).buffer, { status: 200 });
      }
      throw new Error(`unexpected fetch ${String(url)}`);
    });

    const blob = await useAttachmentStore.getState().requestBulkZipBlob('proj-1', ['att-A']);
    fetchSpy.mockRestore();

    expect(blob).toBeInstanceOf(Blob);
    expect((blob as Blob).size).toBeGreaterThan(0);
    // The zip blob's bytes should contain the standard local-file-header
    // signature `PK\x03\x04` (0x504b0304) — proves `client-zip` produced
    // a real archive and not, say, an empty stream.
    const bytes = new Uint8Array(await (blob as Blob).arrayBuffer());
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
    expect(bytes[2]).toBe(0x03);
    expect(bytes[3]).toBe(0x04);
  });

  it('walks bulkFetch entries in order and falls back to attachmentId when no name in cache', async () => {
    const { generateDek, encryptBlob, encodeDekMaterial } = await getCryptoHelpers();

    const dek1 = generateDek();
    const dek2 = generateDek();
    const ct1 = await encryptBlob(new TextEncoder().encode('first'), dek1);
    const ct2 = await encryptBlob(new TextEncoder().encode('second'), dek2);

    // Empty cache: every fileName falls back to the id — proves the
    // dispatch order is `entries`, not whatever order the cache happens
    // to enumerate.
    useAttachmentStore.setState({ byProject: { 'proj-1': [] } });

    bulkFetchMock.mockResolvedValueOnce(
      ok({
        data: [
          {
            attachmentId: 'att-Z',
            originalUrl: 'https://storage/Z.ct',
            originalDekMaterial: encodeDekMaterial(dek1),
            wrappedDekVersion: 1,
            ciphertextSizeBytes: ct1.byteLength,
          },
          {
            attachmentId: 'att-A',
            originalUrl: 'https://storage/A.ct',
            originalDekMaterial: encodeDekMaterial(dek2),
            wrappedDekVersion: 1,
            ciphertextSizeBytes: ct2.byteLength,
          },
        ],
      }),
    );

    const fetchOrder: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const u = String(url);
      fetchOrder.push(u);
      if (u.includes('Z.ct')) return new Response(ct1.slice(0).buffer, { status: 200 });
      if (u.includes('A.ct')) return new Response(ct2.slice(0).buffer, { status: 200 });
      throw new Error(`unexpected fetch ${u}`);
    });

    const blob = await useAttachmentStore
      .getState()
      .requestBulkZipBlob('proj-1', ['att-Z', 'att-A']);
    fetchSpy.mockRestore();

    expect(blob).toBeInstanceOf(Blob);
    // The fetch order matches the request order: Z first, A second.
    expect(fetchOrder.length).toBe(2);
    expect(fetchOrder[0]).toContain('Z.ct');
    expect(fetchOrder[1]).toContain('A.ct');
  });

  it('AC-434: keeps each file of a same-named selection under a name distinct ignoring case', async () => {
    const { generateDek, encryptBlob, encodeDekMaterial } = await getCryptoHelpers();
    const { unzipSync } = await import('fflate');

    // Two `a.txt` plus an `a (2).txt` — the third is the name a naive
    // suffix scheme would generate for the second, so it must not clash.
    // `A.txt` collides with `a.txt` on case-insensitive file systems.
    const files = [
      { id: 'att-1', fileName: 'a.txt', content: 'one' },
      { id: 'att-2', fileName: 'a.txt', content: 'two' },
      { id: 'att-3', fileName: 'a (2).txt', content: 'three' },
      { id: 'att-4', fileName: 'A.txt', content: 'four' },
    ];
    const encrypted = await Promise.all(
      files.map(async (f) => {
        const dek = generateDek();
        const ct = await encryptBlob(new TextEncoder().encode(f.content), dek);
        return { ...f, ct, dekMaterial: encodeDekMaterial(dek) };
      }),
    );

    useAttachmentStore.setState({
      byProject: {
        'proj-1': files.map((f) =>
          makeAttachment({ id: f.id, fileName: f.fileName, kind: 'binary' }),
        ),
      },
    });
    bulkFetchMock.mockResolvedValueOnce(
      ok({
        data: encrypted.map((f) => ({
          attachmentId: f.id,
          originalUrl: `https://storage/${f.id}.ct`,
          originalDekMaterial: f.dekMaterial,
          wrappedDekVersion: 1,
          ciphertextSizeBytes: f.ct.byteLength,
        })),
      }),
    );
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const match = encrypted.find((f) => String(url).includes(`${f.id}.ct`));
      if (!match) throw new Error(`unexpected fetch ${String(url)}`);
      return new Response(match.ct.slice(0).buffer, { status: 200 });
    });

    const blob = await useAttachmentStore.getState().requestBulkZipBlob(
      'proj-1',
      files.map((f) => f.id),
    );
    fetchSpy.mockRestore();

    // `filter` sees every entry, duplicates included; the returned map
    // would collapse them.
    const entryNames: string[] = [];
    const unzipped = unzipSync(new Uint8Array(await (blob as Blob).arrayBuffer()), {
      filter: (entry) => {
        entryNames.push(entry.name);
        return true;
      },
    });
    expect(new Set(entryNames.map((name) => name.toLowerCase())).size).toBe(files.length);
    expect(
      Object.values(unzipped)
        .map((bytes) => new TextDecoder().decode(bytes))
        .sort(),
    ).toEqual(files.map((f) => f.content).sort());
  });

  it('returns null and surfaces the German cap message on BULK_LIMIT_EXCEEDED', async () => {
    bulkFetchMock.mockResolvedValueOnce({
      ok: false,
      error: {
        code: 'BULK_LIMIT_EXCEEDED',
        message: 'Auswahl überschreitet die Grenzen (max. 20 Dateien, 20 MB).',
      },
      category: 'validation',
      sessionExpired: false,
    });

    const blob = await useAttachmentStore
      .getState()
      .requestBulkZipBlob('proj-1', ['att-1', 'att-2']);

    expect(blob).toBeNull();
    expect(useAttachmentStore.getState().error).toBe(
      'Auswahl überschreitet die Grenzen (max. 20 Dateien, 20 MB).',
    );
  });

  it('returns null on a network rejection of the bulk-fetch call', async () => {
    bulkFetchMock.mockRejectedValueOnce(new Error('fetch failed'));

    const blob = await useAttachmentStore.getState().requestBulkZipBlob('proj-1', ['att-1']);

    expect(blob).toBeNull();
    expect(useAttachmentStore.getState().error).toBe(
      'Änderung fehlgeschlagen. Bitte erneut versuchen.',
    );
  });

  it('returns null and logs structured diagnostics when decrypt fails (wrong DEK)', async () => {
    // Mismatched DEK between encrypt-side (real key) and the descriptor
    // (a different key) — AES-GCM auth-tag verification rejects, the
    // error bubbles out of the zip generator, the action surfaces null
    // and a German banner.
    const { generateDek, encryptBlob, encodeDekMaterial } = await getCryptoHelpers();

    const realDek = generateDek();
    const lyingDek = generateDek();
    const ciphertext = await encryptBlob(new TextEncoder().encode('cargo'), realDek);

    bulkFetchMock.mockResolvedValueOnce(
      ok({
        data: [
          {
            attachmentId: 'att-1',
            originalUrl: 'https://storage/wrong.ct',
            originalDekMaterial: encodeDekMaterial(lyingDek),
            wrappedDekVersion: 1,
            ciphertextSizeBytes: ciphertext.byteLength,
          },
        ],
      }),
    );
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(ciphertext.slice(0).buffer, { status: 200 }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const blob = await useAttachmentStore.getState().requestBulkZipBlob('proj-1', ['att-1']);

    fetchSpy.mockRestore();
    expect(blob).toBeNull();
    expect(useAttachmentStore.getState().error).toBe(
      'Änderung fehlgeschlagen. Bitte erneut versuchen.',
    );
    expect(warn).toHaveBeenCalledWith(
      '[bulk-zip] failed',
      expect.objectContaining({ projectId: 'proj-1' }),
    );
  });

  it('returns null and surfaces a banner when a ciphertext GET returns non-2xx', async () => {
    const { generateDek, encryptBlob, encodeDekMaterial } = await getCryptoHelpers();
    const dek = generateDek();
    const ciphertext = await encryptBlob(new TextEncoder().encode('x'), dek);

    bulkFetchMock.mockResolvedValueOnce(
      ok({
        data: [
          {
            attachmentId: 'att-1',
            originalUrl: 'https://storage/expired.ct',
            originalDekMaterial: encodeDekMaterial(dek),
            wrappedDekVersion: 1,
            ciphertextSizeBytes: ciphertext.byteLength,
          },
        ],
      }),
    );
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 403 }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const blob = await useAttachmentStore.getState().requestBulkZipBlob('proj-1', ['att-1']);
    fetchSpy.mockRestore();

    expect(blob).toBeNull();
    expect(useAttachmentStore.getState().error).toBe(
      'Änderung fehlgeschlagen. Bitte erneut versuchen.',
    );
    expect(warn).toHaveBeenCalled();
  });

  it('AC-801: leaves a file whose stored content is missing out of the archive and names it', async () => {
    const { generateDek, encryptBlob, encodeDekMaterial } = await getCryptoHelpers();
    const { unzipSync } = await import('fflate');
    const dek = generateDek();
    const ciphertext = await encryptBlob(new TextEncoder().encode('present'), dek);

    useAttachmentStore.setState({
      byProject: {
        'proj-1': [
          makeAttachment({ id: 'att-gone', fileName: 'fehlt.pdf', kind: 'binary' }),
          makeAttachment({ id: 'att-here', fileName: 'da.pdf', kind: 'binary' }),
        ],
      },
    });
    useToastStore.setState({ toasts: [] });
    bulkFetchMock.mockResolvedValueOnce(
      ok({
        data: ['att-gone', 'att-here'].map((id) => ({
          attachmentId: id,
          originalUrl: `https://storage/${id}.ct`,
          originalDekMaterial: encodeDekMaterial(dek),
          wrappedDekVersion: 1,
          ciphertextSizeBytes: ciphertext.byteLength,
        })),
      }),
    );
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (url) =>
        String(url).includes('att-gone')
          ? new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 })
          : new Response(ciphertext.slice(0).buffer, { status: 200 }),
      );

    const blob = await useAttachmentStore
      .getState()
      .requestBulkZipBlob('proj-1', ['att-gone', 'att-here']);
    fetchSpy.mockRestore();

    const unzipped = unzipSync(new Uint8Array(await (blob as Blob).arrayBuffer()));
    expect(Object.keys(unzipped)).toEqual(['da.pdf']);
    const messages = useToastStore.getState().toasts.map((t) => t.message);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('fehlt.pdf');
    expect(messages[0]).not.toContain('da.pdf');
  });

  it("AC-801: delivers no archive when every file's stored content is missing, and names each", async () => {
    useAttachmentStore.setState({
      byProject: {
        'proj-1': [
          makeAttachment({ id: 'att-1', fileName: 'eins.jpg' }),
          makeAttachment({ id: 'att-2', fileName: 'zwei.pdf', kind: 'binary' }),
        ],
      },
    });
    useToastStore.setState({ toasts: [] });
    bulkFetchMock.mockResolvedValueOnce(
      ok({
        data: ['att-1', 'att-2'].map((id) => ({
          attachmentId: id,
          originalUrl: `https://storage/${id}.ct`,
          originalDekMaterial: 'unused',
          wrappedDekVersion: 1,
          ciphertextSizeBytes: 1,
        })),
      }),
    );
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response(null, { status: 404 }));

    const blob = await useAttachmentStore
      .getState()
      .requestBulkZipBlob('proj-1', ['att-1', 'att-2']);
    fetchSpy.mockRestore();

    expect(blob).toBeNull();
    const messages = useToastStore.getState().toasts.map((t) => t.message);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('eins.jpg');
    expect(messages[0]).toContain('zwei.pdf');
  });

  /** A version-2 body (ADR-0024 § Self-describing objects), built by hand: u32 BE length, envelope, ciphertext. */
  function versionTwoBody(ciphertext: Uint8Array): Uint8Array {
    const envelope = new TextEncoder().encode('age-encryption.org/v1\n-> mlkem768x25519 stub\n');
    const body = new Uint8Array(4 + envelope.byteLength + ciphertext.byteLength);
    new DataView(body.buffer).setUint32(0, envelope.byteLength, false);
    body.set(envelope, 4);
    body.set(ciphertext, 4 + envelope.byteLength);
    return body;
  }

  it('AC-416: decrypts a version-2 body: the ciphertext after its envelope header', async () => {
    const { generateDek, encryptBlob, encodeDekMaterial } = await getCryptoHelpers();
    const { unzipSync } = await import('fflate');
    const dek = generateDek();
    const body = versionTwoBody(await encryptBlob(new TextEncoder().encode('v2 cargo'), dek));

    useAttachmentStore.setState({
      byProject: {
        'proj-1': [makeAttachment({ id: 'att-1', fileName: 'v2.txt', kind: 'binary' })],
      },
    });
    bulkFetchMock.mockResolvedValueOnce(
      ok({
        data: [
          {
            attachmentId: 'att-1',
            originalUrl: 'https://storage/v2.ct',
            originalDekMaterial: encodeDekMaterial(dek),
            wrappedDekVersion: 2,
            ciphertextSizeBytes: body.byteLength,
          },
        ],
      }),
    );
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(body.slice(0).buffer, { status: 200 }));

    const blob = await useAttachmentStore.getState().requestBulkZipBlob('proj-1', ['att-1']);
    fetchSpy.mockRestore();

    const unzipped = unzipSync(new Uint8Array(await (blob as Blob).arrayBuffer()));
    expect(Object.values(unzipped).map((bytes) => new TextDecoder().decode(bytes))).toEqual([
      'v2 cargo',
    ]);
  });

  it.each([
    ['missing', undefined],
    ['unknown', 3],
  ])('AC-418: refuses a body whose format version is %s', async (_name, wrappedDekVersion) => {
    const { generateDek, encryptBlob, encodeDekMaterial } = await getCryptoHelpers();
    const dek = generateDek();
    const ciphertext = await encryptBlob(new TextEncoder().encode('x'), dek);

    bulkFetchMock.mockResolvedValueOnce(
      ok({
        data: [
          {
            attachmentId: 'att-1',
            originalUrl: 'https://storage/unknown.ct',
            originalDekMaterial: encodeDekMaterial(dek),
            // The server never answers without one; the guard is what is tested.
            wrappedDekVersion: wrappedDekVersion as number,
            ciphertextSizeBytes: ciphertext.byteLength,
          },
        ],
      }),
    );
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(ciphertext.slice(0).buffer, { status: 200 }));
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const blob = await useAttachmentStore.getState().requestBulkZipBlob('proj-1', ['att-1']);
    fetchSpy.mockRestore();

    expect(blob).toBeNull();
    expect(useAttachmentStore.getState().error).toBe(
      'Änderung fehlgeschlagen. Bitte erneut versuchen.',
    );
  });
});
