/**
 * Full-account takeout EXPORT builder — ADR-0018 / ADR-0024: assembles the
 * staged archive of data-model.md §5.8 that a `ready` export job serves.
 *
 * Bounded memory (multi-GB takeouts): entries stream into the zip as they are
 * built, and at most ONE attachment is held at a time, so peak memory follows
 * the per-file cap ([C], architecture.md §12.2), not the archive size. The
 * overview, `data.json` and the manifest are buffered whole: business rows,
 * bounded by row count.
 *
 * Per attachment: unwrap the row's `wrappedDek` with the operator-loaded
 * binary `age` identity, fetch the ciphertext by `originalKey`, decrypt, and
 * append the plaintext. The GCM tag is VERIFIED before the plaintext enters
 * the archive (GCM cannot authenticate a partial stream).
 *
 * An attachment that cannot be read is left out, named as missing in the
 * overview, the manifest and the job, and logged with its cause (AC-907,
 * AC-910). Any other fault — envelope read, disk write — fails the job.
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
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { chmod, mkdir } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { ZipArchive } from 'archiver';

import type { Database } from '../db/connection.js';
import { listKeysByIds } from '../repositories/attachment.js';
import type { AttachmentStorageClient } from '../storage/client.js';
import type { ServiceLogger } from './Logger.js';
import { ExportService } from './ExportService.js';
import { KeyEnvelopeService } from './KeyEnvelopeService.js';
import { decryptInvoicePayload } from './invoice/payloadCrypto.js';
import { ciphertextOf } from '../../domain/objectBody.js';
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
import { renderExportOverview } from './export-overview/render.js';
import type { Envelope, MissingFile } from '../../domain/dataExchange.js';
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

/** Throttle window for progress emissions — one frame per second at most. */
const PROGRESS_THROTTLE_MS = 1000;

/**
 * Build the staged export archive and return its location + counters.
 * Throws when the archive itself cannot be built (envelope read, disk write,
 * archive finalize). The caller maps that to `failed` and unlinks the partial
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
  const keysById = await loadAttachmentKeys(
    deps.db,
    attachments.map((a) => a.id),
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

  // 3. Open the staged zip and stream entries into it AS THEY ARE BUILT.
  //    Dir 0700 / file 0600 keep the staged plaintext off other UIDs on
  //    the box (ADR-0024 trust radius); mirrors KeyEnvelopeService / vapid.
  await mkdir(deps.stagingDir, { recursive: true, mode: 0o700 });
  // `mode` only applies on creation — enforce 0700 even if the dir
  // pre-existed (a prior version, or a crash, may have left it 0755).
  await chmod(deps.stagingDir, 0o700);
  const archiveRef = stagedArtifactPath(deps.stagingDir, deps.jobId);
  const out = createWriteStream(archiveRef, { mode: 0o600 });
  const archive = new ZipArchive({ zlib: { level: 9 } });
  archive.on('warning', (err: Error) => {
    deps.logger.error(
      { event: 'takeout-export-archive-warning', error_hint: formatErrorChain(err) },
      'takeout-export-archive-warning',
    );
  });
  // `pipeline` wires archive → file; it resolves on the file's close and
  // rejects on either side's error. It — NOT `archive.finalize()` — is THE
  // completion signal: archiver's `finalize()` promise never settles on a
  // write-side fault (ENOSPC/EIO), so awaiting it would hang the build past
  // the catch. The handled `.catch` keeps a between-appends rejection from
  // surfacing as an unhandled rejection (which would crash the process);
  // the append loop still observes the rejection via the race below.
  const piped = pipeline(archive, out);
  piped.catch(() => {});

  /**
   * Append one entry and wait until the archiver has PROCESSED it (its
   * `entry` event) before returning. `archive.append` only enqueues and
   * never applies backpressure, so without this wait the queue grows with
   * the file count (∝ archive size, worst for incompressible PDFs/JPEGs) —
   * defeating the bounded-memory goal. Waiting per entry keeps at most ONE
   * attachment in flight. The wait is raced against `piped` so a write
   * fault rejects here (→ catch) instead of hanging on a never-fired event.
   */
  const appendEntry = async (bytes: Buffer, name: string): Promise<void> => {
    const processed = once(archive, 'entry');
    archive.append(bytes, { name });
    await Promise.race([processed, piped]);
  };

  // A fresh per-build KeyEnvelopeService against the operator-loaded
  // identity path (borrowed file — no close()).
  const envelopeService = new KeyEnvelopeService({
    recipient: deps.binaryAgeRecipient,
    identityPath: deps.binaryAgeIdentityPath,
  });

  const nextPath = createArchivePaths();
  const pathById = new Map<string, string>();
  const manifestFiles: ManifestFileEntry[] = [];
  const addFile = async (bytes: Buffer, zipPath: string, attachmentId?: string): Promise<void> => {
    await appendEntry(bytes, zipPath);
    manifestFiles.push({
      zipPath,
      sizeBytes: bytes.length,
      sha256: sha256Hex(bytes),
      ...(attachmentId ? { attachmentId } : {}),
    });
  };
  let filesDone = 0;
  let bytesDone = 0;
  let lastProgressAt = 0;

  const emitProgress = async (currentItem: string | null, force: boolean): Promise<void> => {
    const now = Date.now();
    if (!force && now - lastProgressAt < PROGRESS_THROTTLE_MS) return;
    lastProgressAt = now;
    await deps.onProgress({ filesTotal, bytesTotal, filesDone, bytesDone, currentItem });
  };

  try {
    for (const att of attachments) {
      const project = projectOf(att.projectId);
      // One attachment in memory at a time. The await on the storage fetch
      // paces the loop: the local disk write of the previous entry drains
      // while the next is fetched, so the archiver queue stays shallow.
      const plaintext = await readAttachment(att.id, keysById.get(att.id), deps, envelopeService);
      if (!plaintext) {
        missing.push({ attachmentId: att.id, projectId: project.id, fileName: att.fileName });
        await emitProgress(att.fileName, false);
        continue;
      }
      const zipPath = nextPath(project, att);
      await addFile(plaintext, zipPath, att.id);
      pathById.set(att.id, zipPath);

      filesDone += 1;
      bytesDone += plaintext.length;
      await emitProgress(att.fileName, false);
    }

    // After the attachments: only now is known which ones the archive holds.
    const archived: Envelope = {
      ...envelope,
      attachments: envelope.attachments.filter((a) => pathById.has(a.id)),
    };
    const overview = renderExportOverview({ envelope: archived, pathById, missing });
    await addFile(Buffer.from(overview, 'utf-8'), OVERVIEW_PATH);
    await addFile(toJson(archived), DATA_PATH);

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
    await appendEntry(toJson(manifest), MANIFEST_PATH);

    // Fire finalize (NOT awaited — archiver's finalize() promise never
    // settles on a write-side fault; see the `piped` note above) and await
    // the pipeline, which is the real completion signal.
    archive.finalize();
    await piped;
  } catch (err) {
    // Tear down the open streams so a wholesale fault cannot leak an fd or
    // wedge the file handle; the runner unlinks the partial staged archive.
    archive.destroy();
    out.destroy();
    throw err;
  }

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
 * The withheld crypto/storage columns for exactly the envelope's attachment
 * ids. No status filter: the envelope already settled which rows travel
 * (AC-909).
 */
async function loadAttachmentKeys(
  db: Database,
  ids: string[],
): Promise<Map<string, AttachmentKeys>> {
  if (ids.length === 0) return new Map();
  const rows = await listKeysByIds(db, ids);
  return new Map(
    rows.map((r) => [
      r.id,
      {
        originalKey: r.originalKey,
        wrappedDek: r.wrappedDek,
        wrappedDekVersion: r.wrappedDekVersion,
      },
    ]),
  );
}

/**
 * One attachment's plaintext, or `null` when it cannot be read: no row or
 * wrapped DEK, unwrap failure, storage fetch failure, GCM verify failure. The
 * cause is logged with the attachment's id (AC-910).
 *
 * Transient storage faults are already retried inside the S3 client (SDK
 * default: 3 attempts, standard mode with backoff).
 */
async function readAttachment(
  attachmentId: string,
  keys: AttachmentKeys | undefined,
  { storage, logger, jobId }: Pick<BuildExportArchiveDeps, 'storage' | 'logger' | 'jobId'>,
  envelopeService: KeyEnvelopeService,
): Promise<Buffer | null> {
  try {
    if (!keys) throw new Error('row deleted since the export started');
    if (!keys.wrappedDek) throw new Error('wrapped_dek missing on ready row');
    const dek = await envelopeService.unwrap(Buffer.from(keys.wrappedDek, 'base64'));
    const { data } = await storage.download(keys.originalKey);
    const body = data instanceof Buffer ? data : Buffer.from(data);
    return Buffer.from(decryptInvoicePayload(ciphertextOf(body, keys.wrappedDekVersion), dek));
  } catch (err) {
    logger.error(
      {
        event: 'takeout-export-row-failed',
        jobId,
        attachment_id: attachmentId,
        error_hint: formatErrorChain(err),
      },
      'takeout-export-row-failed',
    );
    return null;
  }
}

/** Indented: a person may open it. */
function toJson(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value, null, 2), 'utf-8');
}

function sha256Hex(bytes: Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}
