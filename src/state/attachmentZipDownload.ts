/**
 * ZIP download of a project's attachments, all or a selection, of any
 * size (AC-804; ADR-0024 § Bulk download).
 *
 * Bulk-download requests stay within the caps (AC-415); each file is
 * fetched, decrypted and handed to the zip generator one at a time, and
 * only when the download asks for more, so memory holds one file. The
 * archive streams to disk through the Service Worker
 * (`saveStreamAsDownload`) once its first file is ready, so a download
 * that cannot deliver any file never starts.
 *
 * Outcomes: a missing file is left out and named (AC-801); any other
 * failure ends the download as failed (AC-806) with a German message
 * (AC-807); a cancel by the user ends it silently.
 */

import { makeZip } from 'client-zip';
import { attachmentApi } from '@/api/client';
import { ATTACHMENT_CONFIG } from '@/config/attachmentConfig';
import { STRINGS } from '@/config/strings';
import { bulkFetchBatches } from '@/domain/bulkFetchBatches';
import { decodeDekMaterial, decryptBlob } from '@/domain/clientEncryption';
import { createDistinctNamer } from '@/domain/filename';
import { ciphertextOf } from '@/domain/objectBody';
import type { Attachment } from '@/domain/types';
import { saveStreamAsDownload } from '@/sw/streamDownload';
import { handleSessionExpired } from './sessionExpired';
import { useToastStore } from './toastStore';

/** Storage's answer for an object that is gone (AC-801); the SW reads it the same way. */
const STORAGE_OBJECT_ABSENT_STATUS = 404;

type ZipEntry = { name: string; input: Uint8Array };
/** How the download ended, as its stream saw it. */
type Ending = { kind: 'complete' } | { kind: 'cancelled' } | { kind: 'failed'; error: unknown };

class SessionExpired extends Error {}

export async function downloadAttachmentsZip(
  projectId: string,
  attachments: readonly Attachment[],
  fileName: string,
): Promise<void> {
  const missing: string[] = [];
  const entries = zipEntries(projectId, attachments, missing);

  let first: IteratorResult<ZipEntry>;
  try {
    first = await entries.next();
  } catch (err) {
    reportFailure(projectId, attachments.length, err);
    return;
  }
  if (first.done) {
    reportMissing(missing);
    return;
  }

  const { stream, ended } = archiveStream(first.value, entries);
  try {
    await saveStreamAsDownload(stream, fileName);
  } catch (err) {
    void stream.cancel();
    reportFailure(projectId, attachments.length, err);
    return;
  }

  const ending = await ended;
  if (ending.kind === 'failed') {
    reportFailure(projectId, attachments.length, ending.error);
    return;
  }
  if (ending.kind === 'complete') reportMissing(missing);
}

/**
 * The archive's entries, in the attachments' order: one bulk-download
 * request per batch, then each file fetched and decrypted on demand.
 */
async function* zipEntries(
  projectId: string,
  attachments: readonly Attachment[],
  missing: string[],
): AsyncGenerator<ZipEntry> {
  const distinctName = createDistinctNamer();
  const batches = bulkFetchBatches(attachments, {
    maxFiles: ATTACHMENT_CONFIG.bulkDownloadMaxFiles,
    maxBytes: ATTACHMENT_CONFIG.bulkDownloadMaxBytes,
  });
  for (const batch of batches) {
    const result = await attachmentApi.bulkFetch(
      projectId,
      batch.map((a) => a.id),
    );
    if (!result.ok) {
      if (result.sessionExpired) throw new SessionExpired();
      throw new Error(`bulk-fetch refused: ${result.error.code}`);
    }
    const nameById = new Map(batch.map((a) => [a.id, a.fileName]));
    for (const entry of result.data.data) {
      const name = nameById.get(entry.attachmentId) ?? entry.attachmentId;
      const response = await fetch(entry.originalUrl);
      if (response.status === STORAGE_OBJECT_ABSENT_STATUS) {
        missing.push(name);
        continue;
      }
      if (!response.ok) throw new Error(`storage GET failed: status=${response.status}`);
      const body = new Uint8Array(await response.arrayBuffer());
      const plaintext = await decryptBlob(
        ciphertextOf(body, entry.wrappedDekVersion),
        decodeDekMaterial(entry.originalDekMaterial),
      );
      yield { name: distinctName(name), input: plaintext };
    }
  }
}

/**
 * The zip of `first` and the remaining entries, pulled only as the
 * download reads, plus how the download ended.
 */
function archiveStream(
  first: ZipEntry,
  rest: AsyncGenerator<ZipEntry>,
): {
  stream: ReadableStream<Uint8Array>;
  ended: Promise<Ending>;
} {
  async function* all(): AsyncGenerator<ZipEntry> {
    yield first;
    yield* rest;
  }
  const zip = makeZip(all()).getReader();
  let settle!: (ending: Ending) => void;
  const ended = new Promise<Ending>((resolve) => {
    settle = resolve;
  });
  let cancelled = false;

  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await zip.read();
        } catch (error) {
          if (cancelled) return;
          controller.error(error);
          settle({ kind: 'failed', error });
          return;
        }
        if (cancelled) return;
        if (chunk.done) {
          controller.close();
          settle({ kind: 'complete' });
        } else {
          controller.enqueue(chunk.value);
        }
      },
      async cancel(reason) {
        cancelled = true;
        settle({ kind: 'cancelled' });
        await zip.cancel(reason).catch(() => {});
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, ended };
}

function reportFailure(projectId: string, count: number, err: unknown): void {
  if (err instanceof SessionExpired) {
    handleSessionExpired();
    return;
  }
  console.warn('[bulk-zip] failed', {
    projectId,
    count,
    details: err instanceof Error ? `${err.name}: ${err.message}` : err,
  });
  useToastStore.getState().show('error', STRINGS.attachments.zipDownloadFailed);
}

function reportMissing(missing: string[]): void {
  if (missing.length === 0) return;
  // Sticky: the user needs time to read the names.
  useToastStore
    .getState()
    .show('error', STRINGS.attachments.zipFilesMissing(missing), { durationMs: 0 });
}
