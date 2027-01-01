/**
 * Attachment state — per-project list cache, pending-upload tracking,
 * and orchestration of the client-side upload pipeline.
 *
 * Surface (ui/project-detail.md §8.15):
 *   - `byProject[projectId]` caches the `status = 'ready'` list the
 *     gallery and binary list render from.
 *   - `pendingUploads[clientId]` tracks in-flight or failed uploads; the
 *     upload bar shows them on every view (AC-832, AC-916).
 *   - `loadErrorByProject[projectId]` carries a failed list load's German
 *     message; the lists show it in their place (AC-808).
 *   - Failed mutations say so in a German toast (AC-755).
 *
 * Upload orchestration (`uploadFile` + `retryUpload`) runs the full
 * happy-path: pipeline → init → MD5 → sign → PUT thumbnail → PUT original →
 * complete → refetch, a few uploads at a time (`uploadTurns.ts`). A lost
 * connection, a hanging one included (`uploadStall.ts`), makes it start over by
 * itself (`uploadConnection.ts`, AC-968). Any other failure marks the pending
 * row `failed` with a German message; only the user starts that one again.
 */

import { create } from 'zustand';
import { attachmentApi } from '@/api/client';
import { STRINGS } from '@/config/strings';
import type { Attachment, AttachmentLabel } from '@/domain/types';
import { computeMd5Base64 } from '@/domain/attachmentChecksum';
import { encodeDekMaterial, encryptBlob, generateDek } from '@/domain/clientEncryption';
import { decodeObjectHeader } from '@/domain/objectBody';
import { isVideo, sizeCapOf } from '@/domain/attachments';
import { runImagePipeline, type ProcessedUpload } from '@/domain/imagePipeline';
import { runVideoPipeline, type VideoProcessing } from '@/domain/videoPipeline';
import { createAnswerOrder } from './answerOrder';
import { downloadAttachmentsZip } from './attachmentZipDownload';
import { handleSessionExpired } from './sessionExpired';
import { putPresigned } from './storagePut';
import { useStorageUsageStore } from './storageUsageStore';
import { useToastStore } from './toastStore';
import { askApp, untilAppAnswers } from './uploadConnection';
import { ConnectionLostError, failWhenStalled } from './uploadStall';
import { takeTurn } from './uploadTurns';
import {
  rememberUpload,
  useUnfinishedUploadStore,
  type RememberedUpload,
} from './unfinishedUploadStore';

const listAnswers = createAnswerOrder();
const trashAnswers = createAnswerOrder();

/**
 * Outcome of a Papierkorb fetch.
 *
 * Discriminated union so the component can render four distinct surfaces
 * without inferring intent from a shared error string. `forbidden` is
 * surfaced separately from `error` because the user copy differs ("Sie
 * haben keinen Zugriff" vs "Erneut versuchen") and the retry affordance
 * makes no sense for a permission denial.
 */
export type TrashFetchOutcome =
  { kind: 'ok' } | { kind: 'forbidden' } | { kind: 'error'; message: string };

export interface PendingUpload {
  clientId: string;
  projectId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  label: AttachmentLabel;
  status: 'initializing' | 'uploading' | 'completing' | 'failed';
  attachmentId: string | null;
  errorMessage: string | null;
  /** False for a file over its size cap: it would only be refused again. */
  canRetry: boolean;
  /** Share done, 0 to 1: of its bytes sent to storage; of a video, shrinking is the first half. */
  progress: number;
}

interface AttachmentState {
  byProject: Record<string, Attachment[]>;
  /**
   * Hidden (Papierkorb) rows per project, fetched lazily on tab open.
   * Separate map from `byProject` so the live gallery / binary list never
   * accidentally read trash entries. Owner / office only — workers
   * trigger 403 on the GET /trash endpoint and never fill this map.
   */
  hiddenByProject: Record<string, Attachment[]>;
  pendingUploads: Record<string, PendingUpload>;
  /** Uploads that arrived since one started while no other ran. */
  arrivedUploads: number;
  /** Uploads that broke off wait for the connection (AC-968). */
  connectionLost: boolean;
  loadErrorByProject: Record<string, string>;

  fetchForProject: (projectId: string) => Promise<void>;
  /**
   * Fetch the project's Papierkorb.
   *
   * Returns a discriminated outcome so the UI can render distinct
   * loading / error / forbidden / empty surfaces. The previous
   * void-returning shape forced the component to read the shared
   * `state.error` field which any other action could overwrite, and
   * left the "fetch in progress vs. fetch errored" cases visually
   * indistinguishable.
   *
   * 403 leaves `hiddenByProject` untouched; the tab is permission-gated
   * upstream, so this branch is defense-in-depth for direct API calls
   * from an unprivileged caller.
   */
  fetchTrashForProject: (projectId: string) => Promise<TrashFetchOutcome>;
  /**
   * Restore a hidden attachment. Optimistic — the row leaves
   * `hiddenByProject` and joins `byProject` immediately; rollback on
   * failure restores the maps to their prior state and surfaces a
   * German error toast. The session-expired branch rolls the maps back
   * before the central handler bounces to the login page so the user
   * does not return to a half-applied UI.
   */
  restoreAttachment: (projectId: string, attachmentId: string) => Promise<void>;
  uploadFile: (
    projectId: string,
    file: File,
    input: { label: AttachmentLabel; hasThumbnail: boolean },
  ) => Promise<void>;
  /**
   * Restart a previously-failed upload for `clientId`. Implicit contract:
   * retry only succeeds while the original `File` is still present in the
   * module-local `FILES_BY_CLIENT_ID` side-map — i.e. the same page
   * lifecycle that first invoked `uploadFile`. A page reload drops the
   * side-map entirely (File handles cannot be persisted), so a retry
   * attempted after reload has no bytes to POST and short-circuits to the
   * canonical `mutationFailed` message. This matches the spec's "page
   * reload cancels an in-flight upload cleanly" wording — there is no
   * file-picker re-prompt; the user re-adds the file from scratch.
   *
   * Within a single lifecycle the retry reuses the cached `ProcessedUpload`
   * (see `FILES_BY_CLIENT_ID.processed`) so the heavy image or video
   * pipeline does not re-run.
   * An unanswered completion is asked again before anything is sent (AC-811).
   */
  retryUpload: (clientId: string) => Promise<void>;
  dismissUpload: (clientId: string) => void;
  /**
   * Abort the in-flight upload identified by `clientId` and drop its
   * pending row. No-op if no such upload exists. Any concurrent request
   * wired to the upload's AbortSignal is cancelled at the transport level.
   * Unlike a dismissed file, a cancelled one counts as unfinished (AC-875).
   */
  cancelUpload: (clientId: string) => void;
  hideAttachment: (projectId: string, attachmentId: string) => Promise<void>;
  /**
   * Download the given attachments of the project as one ZIP, of any
   * size (AC-804). Resolves once the download has ended; outcomes and
   * their messages: `attachmentZipDownload.ts`.
   */
  downloadZip: (projectId: string, attachmentIds: string[], fileName: string) => Promise<void>;
}

/**
 * Side-map from `clientId` → the original `File`, the thumbnail flag,
 * and — once the client pipeline has run successfully — the cached
 * `ProcessedUpload` result. Kept out of Zustand state because `File` /
 * `Blob` are not serialisable and the store must survive being
 * JSON-stringified in devtools / persistence adapters.
 *
 * Lifecycle: populated on `uploadFile`; `processed` is filled in after
 * the first successful image or video pipeline run so that an upload started
 * again, by the user or after a lost connection, reuses the already-encoded
 * blobs instead of encoding again.
 * Cleared entirely on successful complete or `dismissUpload`. A page
 * reload drops the map, so `retryUpload` without a backing file cannot
 * resume — the reload cancels the upload, and the orphan reaper removes
 * the incomplete row (AC-408).
 */
interface PendingFileSlot {
  file: File;
  hasThumbnail: boolean;
  remembered: RememberedUpload;
  processed?: ProcessedUpload;
  /** Set once the server was asked to complete this attachment, until it refuses. */
  completionAsked?: string;
}

/** Of a video's upload. A phone can take longer to shrink a video than to send it. */
const SHRINKING_SHARE = 0.5;

/** In a row, with the app reachable each time: then it is not the signal (AC-832). */
const MAX_BREAKS = 3;

/** What an upload that starts again need not do again. */
function shareKept({ file, processed, completionAsked }: PendingFileSlot): number {
  if (completionAsked) return 1;
  return processed && isVideo(file.type) ? SHRINKING_SHARE : 0;
}

/** The server has no such upload to complete: its content or its row is missing. */
const COMPLETION_REFUSED: readonly string[] = ['CONFLICT', 'NOT_FOUND'];

const FILES_BY_CLIENT_ID = new Map<string, PendingFileSlot>();

/** Test-only: whether the side-map still holds bytes for `clientId`. */
export function __hasPendingFileForTests(clientId: string): boolean {
  return FILES_BY_CLIENT_ID.has(clientId);
}

/**
 * Per-upload `AbortController` map. Stored outside Zustand state so
 * the controller survives store rehydration and stays out of the
 * serialised snapshot. One controller per clientId; aborting it
 * cancels every request wired to its signal and
 * short-circuits the orchestrator's subsequent steps.
 */
const ABORTERS_BY_CLIENT_ID = new Map<string, AbortController>();

/**
 * Generate a client-side id for a new upload. `crypto.randomUUID()` is
 * available in every modern browser and Node 20+. Falls back to a
 * Math.random-based id only to survive legacy test harnesses.
 */
function newClientId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'upload-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
}

/** A version-2 object body (ADR-0024 § Self-describing objects): header, then ciphertext. */
function objectBodyBlob(header: Uint8Array, ciphertext: Uint8Array): Blob {
  return new Blob(
    [header.slice().buffer as ArrayBuffer, ciphertext.slice().buffer as ArrayBuffer],
    {
      type: 'application/octet-stream',
    },
  );
}

export const useAttachmentStore = create<AttachmentState>((set, get) => {
  // Helpers that close over `set` / `get` — defined inside the factory
  // so the zustand API is still exposed as a plain object of actions.

  function updatePending(clientId: string, patch: Partial<PendingUpload>): void {
    set((s) => {
      const current = s.pendingUploads[clientId];
      if (!current) return s;
      return {
        pendingUploads: {
          ...s.pendingUploads,
          [clientId]: { ...current, ...patch },
        },
      };
    });
  }

  /** Call before an upload starts: the first while no other runs starts the count anew. */
  function countFromHere(): void {
    const uploads = Object.values(get().pendingUploads);
    if (uploads.every((upload) => upload.status === 'failed')) set({ arrivedUploads: 0 });
  }

  /**
   * Mark a pending upload as failed; the upload bar shows it.
   *
   * `cause` is developer-only diagnostic context — surfaced via
   * `console.warn` so a developer triaging a failed upload can see WHICH
   * stage and why, while the user-facing copy stays generic. Optional so
   * the existing call sites that haven't been wired up yet still get a
   * baseline log via the pending row's status.
   */
  function markFailed(
    clientId: string,
    message: string,
    cause?: { stage: string; details?: unknown },
  ): void {
    const pending = get().pendingUploads[clientId];
    if (pending) {
      console.warn('[upload] failed', {
        clientId,
        fileName: pending.fileName,
        mimeType: pending.mimeType,
        sizeBytes: pending.sizeBytes,
        stage: cause?.stage ?? pending.status,
        userMessage: message,
        details: cause?.details,
      });
    }
    updatePending(clientId, { status: 'failed', errorMessage: message });
  }

  /** Whether a file is over the size cap of its type; if so, the upload has failed (AC-831). */
  function refusedAsTooLarge(clientId: string, mimeType: string, sizeBytes: number): boolean {
    const cap = sizeCapOf(mimeType);
    if (sizeBytes <= cap.bytes) return false;
    forget(clientId);
    markFailed(clientId, cap.message, {
      stage: 'size-cap',
      details: { sizeBytes, cap: cap.bytes },
    });
    updatePending(clientId, { canRetry: false });
    return true;
  }

  /**
   * Loads the code that processes videos — shrinking and the thumbnail: a large
   * library that most visits never need. Without it the upload must not go on
   * with the file as picked, which is for videos that cannot be shrunk (AC-920).
   */
  async function loadVideoProcessing(signal: AbortSignal): Promise<VideoProcessing> {
    try {
      const { shrinkVideo, encodeVideoThumbnail } = await failWhenStalled(
        signal,
        () => import('@/domain/videoProcessing'),
      );
      return { shrink: shrinkVideo, thumbnail: encodeVideoThumbnail };
    } catch {
      throw new ConnectionLostError(STRINGS.attachments.uploadVideoCodeNotLoaded);
    }
  }

  function removePending(clientId: string, arrived = false): void {
    set((s) => {
      const { [clientId]: _removed, ...rest } = s.pendingUploads;
      return { pendingUploads: rest, arrivedUploads: s.arrivedUploads + (arrived ? 1 : 0) };
    });
    FILES_BY_CLIENT_ID.get(clientId)?.remembered.release();
    FILES_BY_CLIENT_ID.delete(clientId);
    ABORTERS_BY_CLIENT_ID.delete(clientId);
  }

  /** Another upload of the same picked file that this page still has and that may yet arrive. */
  function otherUploadOf(clientId: string): PendingFileSlot | undefined {
    const uploads = get().pendingUploads;
    const file = FILES_BY_CLIENT_ID.get(clientId)?.file;
    return [...FILES_BY_CLIENT_ID].find(
      ([id, other]) =>
        id !== clientId &&
        uploads[id]?.projectId === uploads[clientId]?.projectId &&
        uploads[id]?.canRetry &&
        other.file.name === file?.name &&
        other.file.size === file.size,
    )?.[1];
  }

  /**
   * The user knows that this upload will not arrive. Only the latest pick of a
   * file is remembered: an earlier one still here takes its place.
   */
  function forget(clientId: string): void {
    if (FILES_BY_CLIENT_ID.get(clientId)?.remembered.forget()) {
      otherUploadOf(clientId)?.remembered.rememberAgain();
    }
  }

  /**
   * Core upload orchestration — shared by `uploadFile` (fresh) and an upload
   * that starts again (same `clientId`, fresh run-through). Throws
   * `ConnectionLostError` and leaves the rest to `runInTurn`; handles every
   * other failure.
   */
  async function runUpload(
    clientId: string,
    projectId: string,
    signal: AbortSignal,
    endTurn: () => void,
  ): Promise<void> {
    const slot = FILES_BY_CLIENT_ID.get(clientId);
    const pending = get().pendingUploads[clientId];
    if (!pending) return;
    if (!slot) {
      // No File backing — happens when retry is attempted after a reload
      // drops the side-map. We cannot re-upload without bytes; keep the
      // pending row but surface a clear failure for the user.
      markFailed(clientId, STRINGS.errors.mutationFailed, { stage: 'retry-after-reload' });
      return;
    }

    const { file, hasThumbnail, remembered } = slot;
    const label = pending.label;

    const wasAborted = (): boolean => signal.aborted;

    /**
     * Asks the server to complete the upload. Handles every outcome but a
     * refusal, whose message it returns.
     */
    const complete = async (attachmentId: string): Promise<string | null> => {
      slot.completionAsked = attachmentId;
      const result = await askApp(signal, (requestSignal) =>
        attachmentApi.completeUpload(projectId, attachmentId, requestSignal),
      );
      if (wasAborted()) return null;
      if (!result.ok) {
        if (result.sessionExpired) {
          handleSessionExpired();
          return null;
        }
        const message = result.error.message || STRINGS.errors.mutationFailed;
        if (COMPLETION_REFUSED.includes(result.error.code)) {
          slot.completionAsked = undefined;
          return message;
        }
        markFailed(clientId, message, { stage: 'complete', details: result.error });
        return null;
      }

      // Success toast with the file name (the pending row is about to be
      // dropped, so grab it before removal), then remove the pending entry
      // and refresh the list. Other failed rows stay until the user retries
      // or dismisses them (AC-832).
      useUnfinishedUploadStore.getState().dropSameFile(projectId, file);
      useToastStore.getState().show('success', STRINGS.attachments.uploadSuccessToast(file.name));
      removePending(clientId, true);
      // The next upload need not wait for the list.
      endTurn();
      await get().fetchForProject(projectId);
      // Post-mutation: counters moved (pending → ready). Defence in
      // depth alongside the SSE roundtrip — if the channel is
      // unhealthy (proxy issue, dropped reconnect) the badge stays
      // current for the same-tab caller.
      void useStorageUsageStore.getState().refresh();
      return null;
    };

    try {
      // The answer to an earlier completion may have been lost: sending the
      // file again would store it twice (AC-811).
      if (slot.completionAsked && (await complete(slot.completionAsked)) === null) return;

      // Step 1 — client image or video pipeline. Reuse the cached result from a
      // prior successful pipeline run if one exists, otherwise run it and
      // cache the output in case the upload starts again.
      let processed = slot.processed;
      if (!processed) {
        if (isVideo(file.type)) {
          const processing = await loadVideoProcessing(signal);
          if (wasAborted()) return;
          processed = await runVideoPipeline(file, processing, signal, (share) =>
            updatePending(clientId, { progress: share * SHRINKING_SHARE }),
          );
        } else {
          processed = await runImagePipeline(file, { hasThumbnail });
        }
        if (wasAborted()) return;
        slot.processed = processed;
      }

      // Step 2 — per-file size cap on the processed size: a photo or
      // video is measured after re-encoding, a video too long for the cap
      // as picked (AC-831). The server enforces the same cap at init (422)
      // and through the signed `Content-Length` on the PUT.
      if (refusedAsTooLarge(clientId, processed.mimeType, processed.sizeBytes)) return;

      // Step 3 — encrypt each blob with a fresh per-blob 32-byte AES-256
      // GCM DEK (ADR-0024 §Encryption). `nonce(12) || ct || tag(16)` is
      // what follows the header in the stored body; the plaintext never
      // leaves the browser. The DEK material is shipped with the init
      // body so the server can wrap it under the operator's binary `age`
      // recipient.
      const willUploadThumb = hasThumbnail && processed.thumbnail !== null;
      const originalDek = generateDek();
      const originalCiphertext = await encryptBlob(
        new Uint8Array(await processed.original.arrayBuffer()),
        originalDek,
      );
      const thumbDek = willUploadThumb ? generateDek() : null;
      const thumbnailBlob = willUploadThumb ? (processed.thumbnail as Blob) : null;
      const thumbCiphertext =
        thumbnailBlob && thumbDek
          ? await encryptBlob(new Uint8Array(await thumbnailBlob.arrayBuffer()), thumbDek)
          : null;
      if (wasAborted()) return;

      // Step 4 — init (creates a `pending` row). Plaintext sizes + DEK
      // material travel with the request; the server wraps each DEK and
      // answers each object's body header (ADR-0024 § Init flow).
      const initInput = {
        fileName: file.name,
        mimeType: processed.mimeType,
        sizeBytes: processed.sizeBytes,
        label,
        hasThumbnail: willUploadThumb,
        dekMaterial: encodeDekMaterial(originalDek),
        ...(thumbnailBlob && thumbDek
          ? { thumbDekMaterial: encodeDekMaterial(thumbDek), thumbSizeBytes: thumbnailBlob.size }
          : {}),
      };
      const initResult = await askApp(signal, (requestSignal) =>
        attachmentApi.initUpload(projectId, initInput, requestSignal),
      );
      if (wasAborted()) return;
      if (!initResult.ok) {
        if (initResult.sessionExpired) {
          handleSessionExpired();
          return;
        }
        markFailed(clientId, initResult.error.message || STRINGS.errors.mutationFailed, {
          stage: 'init',
          details: initResult.error,
        });
        return;
      }
      const initData = initResult.data;
      remembered.setAttachmentId(initData.attachment.id);

      updatePending(clientId, {
        status: 'uploading',
        attachmentId: initData.attachment.id,
        mimeType: processed.mimeType,
        sizeBytes: processed.sizeBytes,
      });

      // Step 5 — build each body: its header, then its ciphertext. A
      // header that does not parse fails the upload before any PUT.
      // Blob parts are copied through `.slice()`: the Blob constructor
      // refuses `Uint8Array<ArrayBufferLike>` since TS 5.x.
      let originalBody: Blob;
      let thumbBody: Blob | null = null;
      try {
        originalBody = objectBodyBlob(
          decodeObjectHeader(initData.originalHeader),
          originalCiphertext,
        );
        if (thumbCiphertext) {
          if (!initData.thumbnailHeader) throw new Error('init answered no thumbnail header');
          thumbBody = objectBodyBlob(decodeObjectHeader(initData.thumbnailHeader), thumbCiphertext);
        }
      } catch (err) {
        markFailed(clientId, STRINGS.errors.mutationFailed, {
          stage: 'object-header',
          details: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      // Step 6 — sign: the server signs each PUT with `Content-MD5` bound
      // to these exact bodies; the storage provider verifies it on
      // receipt (`BadDigest` on mismatch). MD5 is also the integrity
      // header B2 demands on every PutObject under bucket-default
      // Compliance retention (ADR-0022).
      const contentMd5 = await computeMd5Base64(originalBody);
      const thumbContentMd5 = thumbBody ? await computeMd5Base64(thumbBody) : undefined;
      if (wasAborted()) return;
      const signResult = await askApp(signal, (requestSignal) =>
        attachmentApi.signUpload(
          projectId,
          initData.attachment.id,
          { contentMd5, ...(thumbContentMd5 ? { thumbContentMd5 } : {}) },
          requestSignal,
        ),
      );
      if (wasAborted()) return;
      if (!signResult.ok) {
        if (signResult.sessionExpired) {
          handleSessionExpired();
          return;
        }
        markFailed(clientId, signResult.error.message || STRINGS.errors.mutationFailed, {
          stage: 'sign',
          details: signResult.error,
        });
        return;
      }
      const signed = signResult.data;

      // Step 7 — PUT the thumbnail's body (when present), then the original's.
      // Both URLs expire together, a minute after signing, and storage checks
      // that when a PUT starts: the original may take longer than that (#1552).
      const transfers = [
        ...(thumbBody && signed.thumbnailUpload
          ? [{ stage: 'thumbnail-upload-put', to: signed.thumbnailUpload, body: thumbBody }]
          : []),
        { stage: 'original-upload-put', to: signed.originalUpload, body: originalBody },
      ];
      const totalBytes = transfers.reduce((sum, { body }) => sum + body.size, 0);
      const doneBefore = isVideo(file.type) ? SHRINKING_SHARE : 0;
      let sentBefore = 0;
      for (const { stage, to, body } of transfers) {
        const status = await failWhenStalled(signal, (requestSignal, onProgress) =>
          putPresigned(to, body, requestSignal, (sent) => {
            onProgress();
            const share = (sentBefore + sent) / totalBytes;
            updatePending(clientId, { progress: doneBefore + share * (1 - doneBefore) });
          }),
        );
        if (wasAborted()) return;
        if (status < 200 || status > 299) {
          markFailed(clientId, STRINGS.attachments.uploadTransferFailed, {
            stage,
            details: { status, url: to.url },
          });
          return;
        }
        sentBefore += body.size;
      }

      // Step 8 — complete (server verifies size and header).
      updatePending(clientId, { status: 'completing' });
      const refusal = await complete(initData.attachment.id);
      if (refusal !== null) markFailed(clientId, refusal, { stage: 'complete' });
    } catch (err) {
      // Ignore aborts — the caller intentionally tore the run down; no
      // user-visible failure. Everything else but a lost connection marks failed.
      const aborted = err instanceof DOMException ? err.name === 'AbortError' : signal.aborted;
      if (aborted) return;
      if (err instanceof ConnectionLostError) throw err;
      // Tagged error from the pipeline — surface the specific cause so
      // "compression crashed" is diagnosable from "compressed output too
      // big", rather than collapsing both into the size-cap message. The
      // pipeline already logged a detailed structured warning before
      // throwing, so re-logging here would only echo it.
      if (err instanceof Error && err.message === 'IMAGE_PROCESSING_FAILED') {
        markFailed(clientId, STRINGS.attachments.uploadImageProcessingFailed, {
          stage: 'image-pipeline',
        });
        return;
      }
      markFailed(clientId, STRINGS.errors.mutationFailed, {
        stage: 'unexpected',
        details: err instanceof Error ? `${err.name}: ${err.message}` : err,
      });
    }
  }

  /** The upload counts as running again, from what it need not do again. */
  function startOver(clientId: string): void {
    const slot = FILES_BY_CLIENT_ID.get(clientId);
    updatePending(clientId, {
      status: 'initializing',
      errorMessage: null,
      progress: slot ? shareKept(slot) : 0,
    });
  }

  /**
   * Runs an upload until it has arrived, failed or been cancelled. One whose
   * connection is lost starts over once the app answers, and keeps its turn
   * meanwhile: a waiting one would only break off too (AC-968).
   */
  async function runUntilSettled(
    clientId: string,
    projectId: string,
    signal: AbortSignal,
    endTurn: () => void,
  ): Promise<void> {
    let breaks = 0;
    for (;;) {
      try {
        await runUpload(clientId, projectId, signal, endTurn);
        return;
      } catch (err) {
        if (!(err instanceof ConnectionLostError)) throw err;
        startOver(clientId);
        set({ connectionLost: true });
        const appWasGone = await untilAppAnswers();
        set({ connectionLost: false });
        if (signal.aborted) return;
        breaks = appWasGone ? 0 : breaks + 1;
        if (breaks === MAX_BREAKS) {
          markFailed(clientId, err.message, { stage: 'connection' });
          return;
        }
      }
    }
  }

  /** An upload cancelled while waiting still gets its turn; `runUpload` then finds no row. */
  async function runInTurn(clientId: string, projectId: string): Promise<void> {
    const endTurn = await takeTurn();
    // A retry can start while the transport of the attempt before still unwinds.
    ABORTERS_BY_CLIENT_ID.get(clientId)?.abort();
    const aborter = new AbortController();
    ABORTERS_BY_CLIENT_ID.set(clientId, aborter);
    // The image pipeline cannot be aborted; the next upload need not wait for it.
    aborter.signal.addEventListener('abort', endTurn);
    try {
      await runUntilSettled(clientId, projectId, aborter.signal, endTurn);
    } finally {
      endTurn();
      // Another attempt may have replaced it.
      if (ABORTERS_BY_CLIENT_ID.get(clientId) === aborter) {
        ABORTERS_BY_CLIENT_ID.delete(clientId);
      }
    }
  }

  return {
    byProject: {},
    hiddenByProject: {},
    pendingUploads: {},
    arrivedUploads: 0,
    connectionLost: false,
    loadErrorByProject: {},

    fetchForProject: async (projectId: string) => {
      const isNewestAnswer = listAnswers(projectId);
      const failLoad = (message: string): void =>
        set((s) => ({ loadErrorByProject: { ...s.loadErrorByProject, [projectId]: message } }));
      let result;
      try {
        result = await attachmentApi.list(projectId);
      } catch {
        if (!isNewestAnswer()) return;
        failLoad(STRINGS.errors.networkError);
        return;
      }
      if (!result.ok) {
        if (result.sessionExpired) {
          handleSessionExpired();
          return;
        }
        if (!isNewestAnswer()) return;
        failLoad(result.error.message || STRINGS.errors.serverError);
        return;
      }
      if (!isNewestAnswer()) return;
      useUnfinishedUploadStore.getState().dropArrived(
        projectId,
        result.data.data.map((attachment) => attachment.id),
      );
      set((s) => {
        const { [projectId]: _cleared, ...loadErrorByProject } = s.loadErrorByProject;
        return { byProject: { ...s.byProject, [projectId]: result.data.data }, loadErrorByProject };
      });
    },

    fetchTrashForProject: async (projectId: string) => {
      const isNewestAnswer = trashAnswers(projectId);
      let result;
      try {
        result = await attachmentApi.listTrash(projectId);
      } catch {
        if (!isNewestAnswer()) return { kind: 'ok' };
        return { kind: 'error', message: STRINGS.errors.mutationFailed };
      }
      if (!result.ok) {
        if (result.sessionExpired) {
          handleSessionExpired();
          return { kind: 'error', message: STRINGS.auth.sessionExpiredLogin };
        }
        if (!isNewestAnswer()) return { kind: 'ok' };
        // 403 (caller lacks attachment:trash) leaves the map untouched —
        // the UI gates the tab on permission anyway, so this branch only
        // fires on a direct API call by an unprivileged caller.
        if (result.category === 'authorization') return { kind: 'forbidden' };
        return { kind: 'error', message: result.error.message || STRINGS.errors.mutationFailed };
      }
      if (isNewestAnswer()) {
        set((s) => ({
          hiddenByProject: { ...s.hiddenByProject, [projectId]: result.data.data },
        }));
      }
      return { kind: 'ok' };
    },

    restoreAttachment: async (projectId, attachmentId) => {
      // Optimistic move: row leaves Papierkorb and joins the live list.
      // Rollback both maps on failure.
      const beforeHidden = get().hiddenByProject[projectId];
      const beforeLive = get().byProject[projectId];
      const target = (beforeHidden ?? []).find((a) => a.id === attachmentId);
      if (!target) return;
      const optimistic: Attachment = { ...target, status: 'ready', hiddenAt: null };
      set((s) => ({
        hiddenByProject: {
          ...s.hiddenByProject,
          [projectId]: (s.hiddenByProject[projectId] ?? []).filter((a) => a.id !== attachmentId),
        },
        byProject: {
          ...s.byProject,
          [projectId]: [optimistic, ...(s.byProject[projectId] ?? [])],
        },
      }));

      // Roll back both maps and surface the toast on a terminal failure.
      // Centralised here so the network-error, server-error, and
      // session-expired branches share the same recovery — the previous
      // session-expired branch bounced to login WITHOUT rolling back the
      // optimistic move, leaving an inconsistent UI behind.
      const rollback = (message: string | null): void => {
        set((s) => ({
          hiddenByProject: { ...s.hiddenByProject, [projectId]: beforeHidden ?? [] },
          byProject: { ...s.byProject, [projectId]: beforeLive ?? [] },
        }));
        if (message) useToastStore.getState().show('error', message);
      };

      let result;
      try {
        result = await attachmentApi.restore(projectId, attachmentId);
      } catch {
        rollback(STRINGS.attachments.restoreFailed);
        return;
      }
      if (!result.ok) {
        if (result.sessionExpired) {
          // Roll the optimistic move back BEFORE the central handler
          // navigates away. Suppress the toast — the login redirect is
          // the user-facing signal here, a duplicate error toast would
          // be noise.
          rollback(null);
          handleSessionExpired();
          return;
        }
        rollback(result.error.message || STRINGS.attachments.restoreFailed);
        return;
      }
      // Server response carries the authoritative row (with new
      // version-ids). Replace the optimistic placeholder.
      const restored = result.data;
      set((s) => ({
        byProject: {
          ...s.byProject,
          [projectId]: (s.byProject[projectId] ?? []).map((a) =>
            a.id === attachmentId ? restored : a,
          ),
        },
      }));
      // Post-mutation: counters moved (hidden → ready). Defence in
      // depth alongside the SSE roundtrip.
      void useStorageUsageStore.getState().refresh();
    },

    uploadFile: async (projectId, file, input) => {
      const clientId = newClientId();
      useUnfinishedUploadStore.getState().dropSameFile(projectId, file);
      FILES_BY_CLIENT_ID.set(clientId, {
        file,
        hasThumbnail: input.hasThumbnail,
        remembered: rememberUpload(projectId, clientId, file),
      });
      countFromHere();
      set((s) => ({
        pendingUploads: {
          ...s.pendingUploads,
          [clientId]: {
            clientId,
            projectId,
            fileName: file.name,
            mimeType: file.type,
            sizeBytes: file.size,
            label: input.label,
            status: 'initializing',
            attachmentId: null,
            errorMessage: null,
            canRetry: true,
            progress: 0,
          },
        },
      }));

      // Only photos and videos are re-encoded: any other file is known to be too large now,
      // which the user should not learn only when its turn comes.
      if (!input.hasThumbnail && refusedAsTooLarge(clientId, file.type, file.size)) return;
      await runInTurn(clientId, projectId);
    },

    retryUpload: async (clientId) => {
      const pending = get().pendingUploads[clientId];
      if (!pending) return;
      countFromHere();
      startOver(clientId);
      await runInTurn(clientId, pending.projectId);
    },

    dismissUpload: (clientId) => {
      // Dismiss also aborts any transport still in flight — the user
      // said "forget this" and we should not let a racing POST land a
      // row after the dismiss.
      ABORTERS_BY_CLIENT_ID.get(clientId)?.abort();
      forget(clientId);
      removePending(clientId);
    },

    cancelUpload: (clientId) => {
      ABORTERS_BY_CLIENT_ID.get(clientId)?.abort();
      removePending(clientId);
    },

    hideAttachment: async (projectId, attachmentId) => {
      // Optimistic move: row leaves the live list and joins Papierkorb.
      // Mirrors `restoreAttachment` below — both cache slices stay
      // consistent so a tab switch right after the action shows the
      // up-to-date view without a refetch flash. ProjectDetailPage
      // eagerly fetches the trash for owner / office (to populate the
      // tab badge), so `hiddenByProject[projectId]` is usually a
      // populated array — Papierkorb's mount-time fetch only fires
      // when items is undefined, so a one-sided update would leave
      // Papierkorb showing the stale prefetch result indefinitely.
      // Roll back BOTH maps on every terminal failure path —
      // network-error, server-error, session-expired — so a failed
      // hide doesn't leave the row missing from one side and present
      // on the other.
      const beforeLive = get().byProject[projectId];
      const beforeHidden = get().hiddenByProject[projectId];
      const target = (beforeLive ?? []).find((a) => a.id === attachmentId);
      if (!target) return;
      // Synthetic hidden row — DELETE returns 204 (no body) so we have
      // no authoritative `hiddenAt` to replace this with on success.
      // The next listTrash call (page reload, navigation, restore-
      // triggered refetch) substitutes the server's value. The
      // relative-time label in Papierkorb collapses both to "vor
      // wenigen Sekunden gelöscht", so the user-visible difference is
      // nil.
      const optimistic: Attachment = {
        ...target,
        status: 'hidden',
        hiddenAt: new Date().toISOString(),
      };
      set((s) => ({
        byProject: {
          ...s.byProject,
          [projectId]: (s.byProject[projectId] ?? []).filter((a) => a.id !== attachmentId),
        },
        // Prepend so the just-hidden row sits at the top of Papierkorb
        // — matches the server's `ORDER BY hidden_at DESC` ordering
        // (src/server/repositories/attachment.ts:listHiddenByProject).
        hiddenByProject: {
          ...s.hiddenByProject,
          [projectId]: [optimistic, ...(s.hiddenByProject[projectId] ?? [])],
        },
      }));

      const rollback = (message: string | null): void => {
        set((s) => ({
          byProject: { ...s.byProject, [projectId]: beforeLive ?? [] },
          hiddenByProject: { ...s.hiddenByProject, [projectId]: beforeHidden ?? [] },
        }));
        // AC-755. None on session expiry: the login redirect says it.
        if (message) useToastStore.getState().show('error', message);
      };

      let result;
      try {
        result = await attachmentApi.delete(projectId, attachmentId);
      } catch {
        rollback(STRINGS.errors.mutationFailed);
        return;
      }
      if (!result.ok) {
        if (result.sessionExpired) {
          // Roll the optimistic removal back BEFORE the central handler
          // navigates away.
          rollback(null);
          handleSessionExpired();
          return;
        }
        rollback(result.error.message || STRINGS.errors.mutationFailed);
        return;
      }
      // Post-mutation: counters moved (ready → hidden). Defence in
      // depth alongside the SSE roundtrip.
      void useStorageUsageStore.getState().refresh();
    },

    downloadZip: async (projectId, attachmentIds, fileName) => {
      const byId = new Map((get().byProject[projectId] ?? []).map((a) => [a.id, a]));
      const attachments = attachmentIds.flatMap((id) => byId.get(id) ?? []);
      await downloadAttachmentsZip(projectId, attachments, fileName);
    },
  };
});
