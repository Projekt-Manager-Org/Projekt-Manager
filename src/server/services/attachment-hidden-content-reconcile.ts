/**
 * Boot-time reconcile of attachments whose stored content is hidden —
 * AC-802, AC-803 (issue #1306).
 *
 * A database restore rolls rows back to the dump; the bucket does not. An
 * attachment hidden after the dump comes back `ready` over a delete marker:
 * "Datei fehlt" (AC-436), every export fails on it (AC-585), and the bytes
 * are reaped `L` days after the hide with no Papierkorb entry to restore
 * them from. This moves each such row to the Papierkorb, `hiddenAt` set to
 * when its own version went noncurrent, so the Papierkorb window (AC-426) ends
 * with the bytes.
 *
 *   ready row ── key in current listing? ── yes → untouched
 *                        │ no
 *                own version still listed, superseded after? ── no → untouched (AC-436)
 *                        │ yes
 *                Papierkorb, hiddenAt = when it went noncurrent
 *
 * Runs once in `start.ts`, awaited before `listen`: no user request can race
 * it, and any failure propagates so the process refuses to start (AC-803).
 * In-app for the same reason as the bucket-orphan prune: the bucket and the
 * database are the app's own pair by construction.
 */

import type { Database } from '../db/connection.js';
import type { StorageConfig } from '../storage/client.js';
import { createBucketObjectLister } from '../storage/pruneBucketOrphans.js';
import { createKeyHistoryLister, hiddenSince } from '../storage/keyHistory.js';
import {
  listReadyAttachments,
  markHidden,
  type AttachmentRow,
} from '../repositories/attachment.js';
import { getProjectRowById } from '../repositories/project.js';
import { projectAuditLabel } from '../../domain/audit.js';
import { mutate } from './mutate.js';
import type { ServiceLogger } from './Logger.js';

export const EVENT_HIDDEN_CONTENT_RECONCILE = 'attachment-hidden-content-reconcile';
const ACTOR_REASON = 'hidden-content-reconcile';

export interface ReconcileHiddenContentDeps {
  db: Database;
  storage: StorageConfig;
  logger: ServiceLogger;
}

export async function reconcileHiddenContent(
  deps: ReconcileHiddenContentDeps,
): Promise<{ movedCount: number }> {
  try {
    return await reconcile(deps);
  } catch (err) {
    // Names the boot step in start()'s fatal log line (AC-803).
    throw new Error('hidden-content reconcile failed', { cause: err });
  }
}

async function reconcile(deps: ReconcileHiddenContentDeps): Promise<{ movedCount: number }> {
  const current = new Set(
    (await createBucketObjectLister(deps.storage)()).map((object) => object.key),
  );
  const unlisted = (await listReadyAttachments(deps.db)).filter(
    (row) => !current.has(row.originalKey),
  );

  const histories = createKeyHistoryLister(deps.storage);
  let movedCount = 0;
  try {
    for (const row of unlisted) {
      if (!row.versionId) continue;
      const since = hiddenSince(await histories.list(row.originalKey), row.versionId);
      if (!since) continue;
      await moveToPapierkorb(deps.db, row, since);
      movedCount += 1;
    }
  } finally {
    histories.close();
  }

  deps.logger.info(
    {
      event: EVENT_HIDDEN_CONTENT_RECONCILE,
      unlisted_count: unlisted.length,
      moved_count: movedCount,
    },
    EVENT_HIDDEN_CONTENT_RECONCILE,
  );
  return { movedCount };
}

async function moveToPapierkorb(db: Database, row: AttachmentRow, hiddenAt: Date): Promise<void> {
  await mutate(
    db,
    { actorKind: 'system', actorReason: ACTOR_REASON, correlationId: null },
    {
      entityType: 'attachment',
      action: 'attachment:hide',
      run: async (tx) => {
        // Before `listen`, nothing else writes: a lost CAS is a fault.
        const hidden = await markHidden(tx, row.id, hiddenAt);
        if (!hidden) {
          throw new Error(`attachment ${row.id} is no longer ready`);
        }
        const project = await getProjectRowById(tx, row.projectId);
        if (!project) {
          throw new Error(`attachment ${row.id} references missing project ${row.projectId}`);
        }
        return {
          entityId: row.id,
          entityLabel: row.filename,
          value: null,
          before: {
            projectId: row.projectId,
            attachmentId: row.id,
            label: row.label,
            mimeType: row.mimeType,
            sizeBytes: row.sizeBytes,
          },
          after: { hiddenAt: hiddenAt.toISOString() },
          ancestorEntityType: 'project',
          ancestorEntityId: row.projectId,
          ancestorEntityLabel: projectAuditLabel(project),
        };
      },
    },
  );
}
