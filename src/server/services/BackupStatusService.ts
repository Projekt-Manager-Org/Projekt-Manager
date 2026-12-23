/**
 * Read-side service for the backup-freshness surface.
 *
 * The write path (upsert on each run) lives in `services/backup.ts`. This
 * service carries the READ surface so routes can render the badge without
 * reaching into the repository (ARCHITECTURE.md § Architecture Overview —
 * routes delegate to services, not repositories).
 */

import type { Database } from '../db/connection.js';
import { getBackupStatus, type BackupStatus } from '../repositories/backupStatus.js';

export class BackupStatusService {
  constructor(private db: Database) {}

  /** Read the current backup status. */
  read(): Promise<BackupStatus> {
    return getBackupStatus(this.db);
  }
}
