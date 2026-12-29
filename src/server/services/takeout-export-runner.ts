/**
 * Full-account takeout EXPORT job runner — ADR-0018 / ADR-0024,
 * verification.md §15.14, data-model.md §5.18.
 *
 * Owns the asynchronous, fire-and-forget build a `POST /api/export-jobs`
 * kicks off: it advances the `data_exchange_job` row through
 * `pending → running → ready | failed` via `DataExchangeJobService`,
 * driving `buildExportArchive` in between.
 *
 * The EXACTLY ONE `audit_log` row at the terminal transition (AC-332) is
 * written by `markReady` / `markFailed` ATOMICALLY with the status flip —
 * the runner only supplies the counts. See `DataExchangeJobService` for why
 * this is folded into the service's transaction rather than a second write
 * here. Progress updates
 * write no audit rows and do not route through `mutate()`.
 *
 * The runner never throws — it runs detached from the originating
 * request (which already returned 201). A wholesale build fault is
 * recorded on the row (`failed` + the user's reason in `error_detail`) and
 * the audit trail, its technical cause in the log — not surfaced to a caller.
 */

import { rm } from 'node:fs/promises';

import type { Database } from '../db/connection.js';
import type { AuthUser } from '../middleware/auth.js';
import type { AttachmentStorageClient } from '../storage/client.js';
import type { ServiceLogger } from './Logger.js';
import { STRINGS } from '../../config/strings.js';
import { formatBytes } from '../../domain/formatBytes.js';
import type { DataExchangeJobService } from './DataExchangeJobService.js';
import { NotEnoughSpaceError } from './freeSpace.js';
import { buildExportArchive } from './takeout-export-builder.js';
import { stagedArtifactPath } from './takeout-staging.js';
import { formatErrorChain } from '../format-error-chain.js';

export interface RunExportBuildDeps {
  db: Database;
  jobs: DataExchangeJobService;
  storage: AttachmentStorageClient;
  caller: AuthUser;
  jobId: string;
  logger: ServiceLogger;
  /** Operator-loaded binary `age` recipient (post-quantum public key). */
  binaryAgeRecipient: string;
  /** Tmpfs-resident path to the operator-loaded binary `age` private identity. */
  binaryAgeIdentityPath: string;
  /** VPS-local staging directory (TAKEOUT_STAGING_DIR). */
  stagingDir: string;
  /** The commit this application was built from; `null` when unknown. */
  appVersion: string | null;
}

/**
 * Drive one export build to its terminal state. Advances
 * `pending → running`, builds the staged archive, then `→ ready` (or
 * `→ failed` on a wholesale fault), and writes the single terminal
 * `audit_log` row. Resolves once the job is terminal; never rejects.
 */
export async function runExportBuild(deps: RunExportBuildDeps): Promise<void> {
  const { db, jobs, storage, caller, jobId, logger } = deps;
  try {
    await jobs.markRunning(jobId);

    const result = await buildExportArchive({
      db,
      storage,
      logger,
      caller,
      binaryAgeRecipient: deps.binaryAgeRecipient,
      binaryAgeIdentityPath: deps.binaryAgeIdentityPath,
      stagingDir: deps.stagingDir,
      jobId,
      appVersion: deps.appVersion,
      onProgress: async (p) => {
        // Throttling lives in the builder (≈1/s); this sink just forwards
        // the counters. `filesTotal`/`bytesTotal` ride every tick so the
        // readout shows both denominators from the first frame.
        // updateProgress emits a (throttled) invalidation frame and writes
        // NO audit row.
        await jobs.updateProgress(jobId, {
          filesTotal: p.filesTotal,
          bytesTotal: p.bytesTotal,
          filesDone: p.filesDone,
          bytesDone: p.bytesDone,
          currentItem: p.currentItem,
        });
      },
    });

    // Stamp the final totals, then flip to ready with the staged archive
    // location. markReady stamps finishedAt — the staging reaper's age
    // anchor (AC-589). Re-assert the terminal counts here so a throttled
    // frame that dropped the last increment cannot leave a stale readout.
    await jobs.updateProgress(jobId, {
      filesTotal: result.filesTotal,
      bytesTotal: result.bytesTotal,
      filesDone: result.filesDone,
      bytesDone: result.bytesDone,
      currentItem: null,
    });
    await jobs.markReady(jobId, result.archiveRef, result.missingFiles, {
      filesTotal: result.filesTotal,
      filesDone: result.filesDone,
      bytesDone: result.bytesDone,
      filesMissing: result.missingFiles.length,
    });
  } catch (err) {
    // The cause goes to the log only (AC-809, AC-810).
    logger.error(
      { event: 'takeout-export-build-failed', jobId, error_hint: formatErrorChain(err), err },
      'takeout-export-build-failed',
    );
    try {
      await jobs.markFailed(jobId, failureReason(err));
    } catch (innerErr) {
      // Last-resort: the row could not be moved to failed (e.g. it was
      // deleted). Log and give up — there is no caller to surface this to.
      logger.error(
        {
          event: 'takeout-export-mark-failed-error',
          jobId,
          error_hint: formatErrorChain(innerErr),
        },
        'takeout-export-mark-failed-error',
      );
    }
    // Best-effort: remove any partially-staged plaintext archive the failed
    // build left on disk. `archiveRef` is unset on a failed row, so the TTL
    // reaper (which sweeps ready rows by `archive_ref`) would never reclaim
    // it — without this the partial plaintext would persist past the TTL.
    // The name comes from `stagedArtifactPath` — the single source of the
    // convention — not hand-built, so it cannot drift from the builder's.
    try {
      await rm(stagedArtifactPath(deps.stagingDir, jobId), { force: true });
    } catch (rmErr) {
      logger.error(
        {
          event: 'takeout-export-staged-cleanup-failed',
          jobId,
          error_hint: formatErrorChain(rmErr),
        },
        'takeout-export-staged-cleanup-failed',
      );
    }
  }
}

/** What the user reads. Of the causes, only missing disk space is one they can act on (AC-809, AC-915). */
function failureReason(err: unknown): string {
  if (!(err instanceof NotEnoughSpaceError)) return STRINGS.dataExchange.failedInternal;
  return STRINGS.dataExchange.failedNoSpace(
    formatBytes(err.neededBytes),
    formatBytes(err.freeBytes),
  );
}
