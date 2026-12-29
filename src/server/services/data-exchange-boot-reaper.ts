/**
 * Export job boot reconciliation — data-model.md §5.18, AC-331, AC-600,
 * AC-332.
 *
 * An export runs in-process (ADR-0021) and detached from its request, so a
 * restart abandons any job left `pending` or `running`. Left untouched, such a
 * row occupies the one active slot forever: every later create returns
 * `409 EXPORT_JOB_ACTIVE`, with no API recovery path. On boot we mark every
 * abandoned job `failed` with its terminal audit row (the operator retries) and
 * delete its half-written `<jobId>.zip`: the TTL reaper sweeps only finished
 * archives, so without this the partial plaintext would stay on disk.
 *
 * One-shot: run after `migrate` and before `app.listen`, parity with the boot
 * session cleanup (`deleteExpiredSessions`).
 *
 * Operational-log contract mirrors the staging reaper (AC-589): exactly one
 * info line with `event`, `reaped_count` (non-negative; 0 on no-op), `ran_at`
 * (ISO 8601). Each reaped job gets an error line naming it and the restart
 * (AC-810); its `error_detail` holds the user's German reason. A per-file
 * unlink fault is logged on the error channel and the row stays `failed` — the
 * slot-freeing UPDATE is the load-bearing effect.
 */

import { rm } from 'node:fs/promises';

import type { Database } from '../db/connection.js';
import { STRINGS } from '../../config/strings.js';
import { findUnfinishedDataExchangeJobs } from '../repositories/dataExchangeJob.js';
import type { ServiceLogger } from './Logger.js';
import { DataExchangeJobService } from './DataExchangeJobService.js';
import { stagedArtifactPath } from './takeout-staging.js';
import { formatErrorChain } from '../format-error-chain.js';

export const EVENT_DATA_EXCHANGE_BOOT_REAPER = 'data-exchange-boot-reaper';

/** The technical cause logged for a boot-reaped job (AC-810). */
const BOOT_REAP_CAUSE = 'reaped on boot: process restart abandoned the job';

export interface ReapAbandonedDataExchangeJobsDeps {
  db: Database;
  /** VPS-local staging directory (TAKEOUT_STAGING_DIR) — partial archives live here. */
  stagingDir: string;
  logger: ServiceLogger;
}

/**
 * Mark every `pending`/`running` export job `failed` and delete its
 * partially-staged archive. Returns the count reaped. Idempotent: a second
 * run finds no abandoned rows and is a no-op.
 */
export async function reapAbandonedDataExchangeJobs(
  deps: ReapAbandonedDataExchangeJobsDeps,
): Promise<number> {
  const now = new Date();
  const abandoned = await findUnfinishedDataExchangeJobs(deps.db);

  // Through the service, so each ended job gets its one audit row (AC-332).
  const jobs = new DataExchangeJobService(deps.db);
  for (const { id } of abandoned) {
    await jobs.markFailed(id, STRINGS.dataExchange.exportRestarted);
    deps.logger.error(
      { event: EVENT_DATA_EXCHANGE_BOOT_REAPER, jobId: id, error_hint: BOOT_REAP_CAUSE },
      EVENT_DATA_EXCHANGE_BOOT_REAPER,
    );

    // Rebuilt from the id: `archive_ref` is set only once a job is ready.
    // `force: true` — a pending job has written no file yet.
    const stagedPath = stagedArtifactPath(deps.stagingDir, id);
    try {
      await rm(stagedPath, { force: true });
    } catch (err) {
      deps.logger.error(
        {
          event: EVENT_DATA_EXCHANGE_BOOT_REAPER,
          error_hint: formatErrorChain(err),
          path: stagedPath,
        },
        EVENT_DATA_EXCHANGE_BOOT_REAPER,
      );
    }
  }

  deps.logger.info(
    {
      event: EVENT_DATA_EXCHANGE_BOOT_REAPER,
      reaped_count: abandoned.length,
      ran_at: now.toISOString(),
    },
    EVENT_DATA_EXCHANGE_BOOT_REAPER,
  );
  return abandoned.length;
}
