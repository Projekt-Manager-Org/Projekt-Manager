/**
 * Read-side service for the backup-freshness surface.
 *
 * The write path (upsert on each run) lives in `services/backup.ts`. This
 * service carries the READ surface so routes can render the badge without
 * reaching into the repository (ARCHITECTURE.md § Architecture Overview —
 * routes delegate to services, not repositories).
 */

import type { Database } from '../db/connection.js';
import type { BackupStatus } from '../../domain/backupBadge.js';
import { getBackupStatus } from '../repositories/backupStatus.js';

export class BackupStatusService {
  constructor(private db: Database) {}

  /** The current backup status, without what the error fields say (AC-974). */
  async read(): Promise<BackupStatus> {
    const record = await getBackupStatus(this.db);
    return {
      lastBackupAt: record.lastBackupAt,
      lastBackupOk: record.lastBackupOk,
      lastDrillAt: record.lastDrillAt,
      lastDrillOk: record.lastDrillOk,
      mirrorFailed: record.mirrorError !== undefined,
    };
  }
}
