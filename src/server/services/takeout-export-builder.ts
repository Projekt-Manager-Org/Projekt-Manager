/**
 * Full-account takeout EXPORT builder — ADR-0018 / ADR-0024: assembles the
 * staged archive of data-model.md §5.8 that a `ready` export job serves.
 *
 * Memory: the app shares its limit with the web server, and a failure here
 * takes the app down (#1548). The zip is written as its entries are built:
 * attachments of `MAX_BYTES_AT_ONCE` in memory and one or two more on their way
 * to the disk, wrapped keys in batches, and the overview, `data.json` and the
 * manifest in parts. Held for the whole build are the envelope and, per
 * attachment, its path, its manifest entry and its entry in the zip's
 * directory: under 2 KB together. What the disk has not taken yet counts too, so
 * the build waits for it (`writeFlushed`).
 * `scripts/export/verify-memory.sh` checks it in the container.
 *
 * Per attachment: unwrap the row's `wrappedDek` with the operator-loaded
 * binary `age` identity, fetch the ciphertext by `originalKey`, decrypt, and
 * append the plaintext. The GCM tag is VERIFIED before the plaintext enters
 * the archive (GCM cannot authenticate a partial stream).
 *
 * What the storage did not give is read once more at the end: a storage away
 * for a minute must leave nothing out (#1608). An attachment that still cannot
 * be read is left out, named as missing in the overview, the manifest and the
 * job, and logged with its cause (AC-907, AC-910). Any other fault — envelope
 * read, disk write — fails the job.
 *
 * The envelope alone says which attachments travel. It is read in a
 * `repeatable read read only` snapshot that commits before the build starts; a
 * second `WHERE status='ready'` query would see a different set, and an upload
 * finishing meanwhile would land in the archive but not in `data.json`. The
 * build looks up only the columns the envelope withholds (`originalKey`,
 * `wrappedDek` — ADR-0024), by the envelope's ids. The snapshot pins the rows,
 * not the bytes: an attachment hidden or purged meanwhile is named as missing.
 *
 * Plaintext stages only inside the trust radius (the VPS-local
 * `TAKEOUT_STAGING_DIR`, dir 0700 / file 0600: the archive holds all business
 * data); B2 sees only per-attachment ciphertext.
 */

import crypto from 'node:crypto';
import { chmod, mkdir, open } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ReadableStream } from 'node:stream/web';
import { makeZip } from 'client-zip';

import type { Database } from '../db/connection.js';
import { listKeysByIds } from '../repositories/attachment.js';
import type { AttachmentStorageClient } from '../storage/client.js';
import type { ServiceLogger } from './Logger.js';
import { ExportService } from './ExportService.js';
import { KeyEnvelopeService } from './KeyEnvelopeService.js';
import { decryptInPlace } from './invoice/payloadCrypto.js';
import { readAhead } from './readAhead.js';
import { ciphertextOf } from '../../domain/objectBody.js';
import { assertFreeSpace } from './freeSpace.js';
import { jsonParts } from './jsonParts.js';
import { stagedArtifactPath } from './takeout-staging.js';
import {
  createArchivePaths,
  DATA_PATH,
  MANIFEST_PATH,
  MANIFEST_VERSION,
  OVERVIEW_PATH,
  type Manifest,
  type ManifestFileEntry,
  type MissingAttachment,
} from './takeout-archive-layout.js';
import { exportOverviewParts } from './export-overview/render.js';
import { ATTACHMENT_CONFIG } from '../../config/attachmentConfig.js';
import type { Envelope, EnvelopeAttachment, MissingFile } from '../../domain/dataExchange.js';
import { buildInvoiceDownloadFilename } from '../../domain/invoice.js';
import type { AuthUser } from '../middleware/auth.js';
import { formatErrorChain } from '../format-error-chain.js';

export interface BuildExportArchiveDeps {
  db: Database;
  storage: AttachmentStorageClient;
  logger: ServiceLogger;
  /** Unscoped caller — threaded to ExportService's scope tripwire (ADR-0019). */
  caller: AuthUser;
  /** Operator-loaded binary `age` recipient (post-quantum public key). */
  binaryAgeRecipient: string;
  /** Tmpfs-resident path to the operator-loaded binary `age` private identity. */
  binaryAgeIdentityPath: string;
  /** VPS-local staging directory (TAKEOUT_STAGING_DIR). */
  stagingDir: string;
  /** The job id — names the staged zip and threads into progress. */
  jobId: string;
  /** The commit this application was built from; `null` when unknown. */
  appVersion: string | null;
  /**
   * Progress sink. The builder throttles calls (~1/s) so a many-file
   * job does not emit a frame per file (AC-602). `filesTotal` /
   * `filesDone` / `bytesTotal` / `bytesDone` count only attachments.
   */
  onProgress: (p: {
    filesTotal: number;
    bytesTotal: number;
    filesDone: number;
    bytesDone: number;
    currentItem: string | null;
  }) => Promise<void>;
}

export interface BuildExportArchiveResult {
  /** Absolute path of the staged zip — recorded as `archiveRef` on markReady. */
  archiveRef: string;
  /** Count of attachments the archive should hold, the missing ones included. */
  filesTotal: number;
  /** Count archived. */
  filesDone: number;
  /** Summed plaintext size of all `ready` attachments (the denominator). */
  bytesTotal: number;
  /** Summed plaintext bytes archived. */
  bytesDone: number;
  /** The attachments the archive lacks (AC-907). */
  missingFiles: MissingFile[];
}

/**
 * The per-row crypto + storage columns the envelope deliberately omits
 * (ADR-0024). Everything else the build needs — path components,
 * plaintext size — comes from the envelope itself.
 */
interface AttachmentKeys {
  originalKey: string;
  wrappedDek: string | null;
  /** Envelope format of the stored object (ADR-0024): 1 = ciphertext alone, 2 = header first. */
  wrappedDekVersion: number;
}

/** Attachments whose wrapped keys are fetched, and held, at a time. */
const KEY_BATCH_SIZE = 500;

/**
 * Attachments read at once: the export mostly waits for the storage (#1653).
 * Each costs an `age` process, and from 16 on those fill the CPU the users need.
 */
const MAX_FILES_AT_ONCE = 8;

/**
 * Their size together: one of the largest files, which the memory must hold
 * anyway. The database's size is what a file takes, as it is decrypted in place.
 */
const MAX_BYTES_AT_ONCE = ATTACHMENT_CONFIG.videoCapBytes;

/** Rows per attachment in the overview, `data.json`, the manifest and the zip's own directory, rounded up. */
const LISTING_BYTES_PER_FILE = 2000;

/** Written to the archive before waiting for the disk. */
const MAX_UNFLUSHED_BYTES = 16 * 1024 * 1024;

/** Text is written to the zip in chunks of about this size. */
const TEXT_CHUNK_CHARS = 64 * 1024;

/**
 * From the last failed read to the second one. A storage away for a minute is
 * back by then, with time to start.
 */
const STORAGE_RETURN_MS = 90_000;

interface ZipEntry {
  name: string;
  input: Uint8Array | AsyncIterable<Uint8Array>;
}

/** Throttle window for progress emissions — one frame per second at most. */
const PROGRESS_THROTTLE_MS = 1000;

/**
 * Build the staged export archive and return its location + counters.
 * Throws when the archive itself cannot be built (envelope read, too little
 * disk space, disk write). The caller maps that to `failed` and unlinks the partial
 * staged file.
 */
export async function buildExportArchive(
  deps: BuildExportArchiveDeps,
): Promise<BuildExportArchiveResult> {
  // 1. Materialize the envelope. ExportService runs its own
  //    REPEATABLE READ READ ONLY snapshot.
  const envelope = await new ExportService(deps.db).export(deps.caller);

  // 2. The archive set IS the envelope's attachment set. Oldest first, so the
  //    same names get the same ` (2)` in each export.
  const attachments = [...envelope.attachments].sort((a, b) =>
    `${a.createdAt} ${a.id}` < `${b.createdAt} ${b.id}` ? -1 : 1,
  );
  const projectById = new Map(envelope.projects.map((p) => [p.id, p]));
  const projectOf = (projectId: string) => {
    const project = projectById.get(projectId);
    if (!project) throw new Error(`project ${projectId} not in envelope`);
    return project;
  };
  const missing: MissingAttachment[] = invoicePdfsNotHeld(envelope);
  const filesTotal = attachments.length + missing.length;
  // bytesTotal is the live readout's denominator (data-model.md §5.18,
  // ui/daten.md §8.11): the summed plaintext size of every row in the
  // envelope, known up front from its metadata.
  const bytesTotal = attachments.reduce((sum, a) => sum + a.sizeBytes, 0);

  // 3. Dir 0700 / file 0600 keep the staged plaintext off other UIDs on
  //    the box (ADR-0024 trust radius); mirrors KeyEnvelopeService / vapid.
  await mkdir(deps.stagingDir, { recursive: true, mode: 0o700 });
  // `mode` only applies on creation — enforce 0700 even if the dir
  // pre-existed (a prior version, or a crash, may have left it 0755).
  await chmod(deps.stagingDir, 0o700);
  // Files are stored, not compressed, so the size is known up front.
  await assertFreeSpace(deps.stagingDir, bytesTotal + filesTotal * LISTING_BYTES_PER_FILE);

  // A fresh per-build KeyEnvelopeService against the operator-loaded
  // identity path (borrowed file — no close()).
  const envelopeService = new KeyEnvelopeService({
    recipient: deps.binaryAgeRecipient,
    identityPath: deps.binaryAgeIdentityPath,
  });

  // Named before the first read, so that a file read later keeps its place among
  // others of the same name.
  const nextPath = createArchivePaths();
  const pathById = new Map(
    attachments.map((a) => [a.id, nextPath(projectOf(a.projectId), a)] as const),
  );
  const manifestFiles: ManifestFileEntry[] = [];
  let filesDone = 0;
  let bytesDone = 0;
  let lastProgressAt = 0;
  let lastStorageFaultAt = 0;

  const emitProgress = async (currentItem: string | null, force: boolean): Promise<void> => {
    const now = Date.now();
    if (!force && now - lastProgressAt < PROGRESS_THROTTLE_MS) return;
    lastProgressAt = now;
    await deps.onProgress({ filesTotal, bytesTotal, filesDone, bytesDone, currentItem });
  };

  const listFile = (zipPath: string, sizeBytes: number, sha256: string, attachmentId?: string) => {
    manifestFiles.push({ zipPath, sizeBytes, sha256, ...(attachmentId ? { attachmentId } : {}) });
  };

  /** A text file's content; lists the file once it is written. */
  async function* listedText(zipPath: string, parts: Iterable<string>): AsyncGenerator<Buffer> {
    const hash = crypto.createHash('sha256');
    let sizeBytes = 0;
    for (const chunk of textChunks(parts)) {
      hash.update(chunk);
      sizeBytes += chunk.length;
      yield chunk;
    }
    listFile(zipPath, sizeBytes, hash.digest('hex'));
  }

  const nameMissing = ({ id, projectId, fileName }: EnvelopeAttachment) => {
    missing.push({ attachmentId: id, projectId, fileName });
    pathById.delete(id);
  };

  /** The files among `toRead` that can be read; `onStorageFault` gets those the storage did not give. */
  async function* fileEntries(
    toRead: EnvelopeAttachment[],
    onStorageFault: (attachment: EnvelopeAttachment) => void,
  ): AsyncGenerator<ZipEntry> {
    let storageAway = false;
    const reads = readAhead(withKeys(deps.db, toRead), {
      // While it is away, more at once would only fail more files.
      maxItems: () => (storageAway ? 1 : MAX_FILES_AT_ONCE),
      maxBytes: MAX_BYTES_AT_ONCE,
      sizeOf: ([att]) => att.sizeBytes,
      read: ([att, keys]) => readAttachment(att.id, keys, deps, envelopeService),
    });
    for await (const [[att], content] of reads) {
      storageAway = content === 'storage-fault';
      if (content === 'storage-fault') {
        lastStorageFaultAt = Date.now();
        onStorageFault(att);
      } else if (content === 'unreadable') {
        nameMissing(att);
      } else {
        const zipPath = pathById.get(att.id)!;
        yield { name: zipPath, input: content };
        const sha256 = crypto.createHash('sha256').update(content).digest('hex');
        listFile(zipPath, content.length, sha256, att.id);

        filesDone += 1;
        bytesDone += content.length;
      }
      await emitProgress(att.fileName, false);
    }
  }

  /**
   * The zip's entries, in order. The zip asks for the next one when it has read
   * the last, so each step may rely on what the ones before it have listed.
   */
  async function* zipEntries(): AsyncGenerator<ZipEntry> {
    const readAgain: EnvelopeAttachment[] = [];
    yield* fileEntries(attachments, (att) => readAgain.push(att));
    if (readAgain.length > 0) {
      // The wait shows the file it is for.
      await emitProgress(readAgain[0]!.fileName, true);
      await sleep(Math.max(0, lastStorageFaultAt + STORAGE_RETURN_MS - Date.now()));
      yield* fileEntries(readAgain, nameMissing);
    }

    // After the attachments: only now is known which ones the archive holds.
    const archived: Envelope = {
      ...envelope,
      attachments: envelope.attachments.filter((a) => pathById.has(a.id)),
    };
    const overview = exportOverviewParts({ envelope: archived, pathById, missing });
    yield { name: OVERVIEW_PATH, input: listedText(OVERVIEW_PATH, overview) };
    yield { name: DATA_PATH, input: listedText(DATA_PATH, jsonParts(archived)) };

    // Last, and not in its own list.
    const manifest: Manifest = {
      manifestVersion: MANIFEST_VERSION,
      appVersion: deps.appVersion,
      exportedAt: envelope.exported_at,
      totalFiles: manifestFiles.length,
      totalBytes: manifestFiles.reduce((sum, f) => sum + f.sizeBytes, 0),
      files: manifestFiles,
      missing,
    };
    yield { name: MANIFEST_PATH, input: Readable.from(textChunks(jsonParts(manifest))) };
  }

  const archiveRef = stagedArtifactPath(deps.stagingDir, deps.jobId);
  // `await using`: after a failed write, the reads under way end before the export does.
  await using entries = zipEntries();
  // Rejects on a fault on either side; the runner unlinks the partial archive.
  await pipeline(
    Readable.fromWeb(makeZip(entries) as ReadableStream<Uint8Array>),
    (chunks: AsyncIterable<Uint8Array>) => writeFlushed(archiveRef, chunks),
  );

  // Final progress frame so the readout settles on the terminal counts.
  await emitProgress(null, true);

  const missingFiles = missing.map(({ fileName, projectId }) => {
    const { number, title } = projectOf(projectId);
    return { fileName, project: `${number} ${title}` };
  });
  return { archiveRef, filesTotal, filesDone, bytesTotal, bytesDone, missingFiles };
}

/**
 * The invoice PDFs the deployment itself has no record of (data-model.md
 * §6.6): after the loss of the storage key, the operator deletes the records
 * of the unreadable attachments (docs/ops/binary-key/recovery.md).
 */
function invoicePdfsNotHeld({ invoices, attachments }: Envelope): MissingAttachment[] {
  const held = new Set(attachments.map((a) => a.id));
  return invoices.flatMap((invoice) => {
    const attachmentId = invoice.renderedPdfBinaryDescriptorId;
    if (!attachmentId || held.has(attachmentId)) return [];
    const fileName = buildInvoiceDownloadFilename(invoice);
    return [{ attachmentId, projectId: invoice.projectId, fileName }];
  });
}

/**
 * Each attachment with the crypto/storage columns the envelope withholds;
 * without them if its row is gone. No status filter: the envelope already
 * settled which rows travel (AC-909).
 */
async function* withKeys(
  db: Database,
  attachments: EnvelopeAttachment[],
): AsyncGenerator<[EnvelopeAttachment, AttachmentKeys | undefined]> {
  for (let i = 0; i < attachments.length; i += KEY_BATCH_SIZE) {
    const batch = attachments.slice(i, i + KEY_BATCH_SIZE);
    const rows = await listKeysByIds(
      db,
      batch.map((a) => a.id),
    );
    const keysById = new Map(rows.map((r) => [r.id, r]));
    for (const attachment of batch) yield [attachment, keysById.get(attachment.id)];
  }
}

/**
 * One attachment's plaintext, or why there is none: `storage-fault` may pass,
 * although the S3 client has already retried; `unreadable` stays: no row or
 * wrapped DEK, unwrap failure, object gone, GCM verify failure. The cause is
 * logged with the attachment's id (AC-910).
 */
async function readAttachment(
  attachmentId: string,
  keys: AttachmentKeys | undefined,
  { storage, logger, jobId }: Pick<BuildExportArchiveDeps, 'storage' | 'logger' | 'jobId'>,
  envelopeService: KeyEnvelopeService,
): Promise<Uint8Array | 'storage-fault' | 'unreadable'> {
  let downloading = false;
  try {
    if (!keys) throw new Error('row deleted since the export started');
    if (!keys.wrappedDek) throw new Error('wrapped_dek missing on ready row');
    const dek = await envelopeService.unwrap(Buffer.from(keys.wrappedDek, 'base64'));
    downloading = true;
    const { data } = await storage.download(keys.originalKey);
    downloading = false;
    return decryptInPlace(ciphertextOf(data, keys.wrappedDekVersion), dek);
  } catch (err) {
    const objectGone = err instanceof Error && err.name === 'NoSuchKey';
    logger.error(
      {
        event: 'takeout-export-row-failed',
        jobId,
        attachment_id: attachmentId,
        error_hint: formatErrorChain(err),
      },
      'takeout-export-row-failed',
    );
    return downloading && !objectGone ? 'storage-fault' : 'unreadable';
  }
}

/**
 * What is written but not yet on the disk counts as the container's memory:
 * with a slow disk it filled the limit (#1531). So wait for the disk regularly.
 */
async function writeFlushed(path: string, chunks: AsyncIterable<Uint8Array>): Promise<void> {
  await using file = await open(path, 'w', 0o600);
  let unflushedBytes = 0;
  for await (const chunk of chunks) {
    await file.appendFile(chunk);
    unflushedBytes += chunk.length;
    if (unflushedBytes < MAX_UNFLUSHED_BYTES) continue;
    await file.datasync();
    unflushedBytes = 0;
  }
}

/** `parts` as UTF-8, joined into chunks worth a write. */
function* textChunks(parts: Iterable<string>): Generator<Buffer> {
  let text = '';
  for (const part of parts) {
    text += part;
    if (text.length < TEXT_CHUNK_CHARS) continue;
    yield Buffer.from(text, 'utf-8');
    text = '';
  }
  if (text) yield Buffer.from(text, 'utf-8');
}
