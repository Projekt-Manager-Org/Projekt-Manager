/**
 * Lifecycle service for the full-account export jobs (ADR-0018,
 * ADR-0024 § Full-account export).
 *
 * Owns the `data_exchange_job` row's state machine
 * (`pending → running → ready | failed`) and the progress counters that
 * back the live readout. Every mutation emits `data_exchange_job_changed`
 * AFTER the write resolves (ADR-0025 post-commit
 * discipline) so the UI refetches the row over its REST endpoint — the
 * SSE frame is an invalidation hint, never a data carrier.
 *
 * Progress is deliberately NOT audited: it is high-frequency and not a
 * business-entity mutation, so it does not route through `mutate()`. The
 * SINGLE terminal audit row (entity_type `data_export`), however, is written
 * by THIS service ATOMICALLY with the terminal status flip (`markReady` /
 * `markFailed`). Folding the row into the same
 * transaction as the status update is what guarantees AC-332's "exactly one
 * row at the terminal transition": the status flip is the commit point a
 * poller waits on, so no observer can ever see a terminal job without its
 * audit row. (The prior split-write — flip status, then insert the row in a
 * second statement — let a poller observe the terminal status and query
 * `audit_log` in the window before the insert committed: a flaky 0-rows.)
 *
 * The export builder owns throttling of `updateProgress`, so a
 * thousand-file job does not emit a thousand SSE frames.
 */

import type { Database } from '../db/connection.js';
import { insertAuditEntry } from '../repositories/audit.js';
import {
  findDataExchangeJob,
  findLatestDataExchangeJob,
  findStagedDataExchangeJobs,
  findUnfinishedDataExchangeJobs,
  insertDataExchangeJob,
  updateDataExchangeJob,
  type DataExchangeJobPatch,
  type DataExchangeJobRow,
} from '../repositories/dataExchangeJob.js';
import type { MissingFile } from '../../domain/dataExchange.js';
import { emitDataExchangeJobChanged } from '../sse/emitters.js';
import { dispatchAuditRows, toAuditLogRow } from './mutate.js';
import type { AuditFields } from '../../config/auditFieldLabels.js';

/** Row shape as selected from the DB (counters are plain numbers). */
export type DataExchangeJob = DataExchangeJobRow;

/**
 * The client-facing projection of a job row — the full row MINUS `archiveRef`
 * and `createdBy`, PLUS `archiveAvailable`: whether the job's staged archive
 * exists — false before it is built and after a sweep deletes it (AC-823).
 */
export type DataExchangeJobDto = Omit<DataExchangeJob, 'archiveRef' | 'createdBy'> & {
  archiveAvailable: boolean;
};

/**
 * Project a job row to the wire DTO the job routes return (Finding F1).
 *
 * The DB row carries two fields the client never consumes and that must NOT
 * leave the server:
 *   - `archiveRef` — an ABSOLUTE VPS-local staging path (e.g.
 *     `/tmp/.../<jobId>.zip`). Leaking an internal filesystem layout to the
 *     browser is needless attack-surface; the download surface is the only
 *     legitimate consumer of the staged path and reads `archiveRef` server-side.
 *   - `createdBy` — the operator's user id. The client already knows who it is;
 *     echoing an internal id back gains nothing and widens exposure.
 *
 * Everything else (counters, status, timestamps, `errorDetail`, `currentItem`)
 * is kept — `updatedAt` included; it is innocuous. Apply this at every JSON
 * send site in the job routes; the `:id/download` handler still reads the raw
 * row's `archiveRef` and must NOT use this projection.
 */
export function toExchangeJobDto(row: DataExchangeJob): DataExchangeJobDto {
  const { archiveRef, createdBy: _createdBy, ...dto } = row;
  return { ...dto, archiveAvailable: archiveRef !== null };
}

/** Incremental progress; `currentItem` is the file/label being processed. */
export interface ProgressUpdate {
  /**
   * Total work units known once the build has enumerated its input.
   * The export builder enumerates the `ready` attachment set lazily, so it
   * carries `filesTotal`/`bytesTotal` on its first progress tick
   * (data-model.md §5.18). `bytesTotal` is the byte readout's denominator
   * (ui/daten.md §8.11).
   */
  filesTotal?: number;
  bytesTotal?: number;
  filesDone?: number;
  bytesDone?: number;
  currentItem?: string | null;
}

/** The terminal audit row's content; the service fills its constant envelope. */
interface TerminalAuditRow {
  action: 'export_built' | 'export_failed';
  entityLabel: string;
  payload: AuditFields;
}

export class DataExchangeJobService {
  constructor(private readonly db: Database) {}

  /** Create a fresh `pending` job and emit one invalidation frame. */
  async create(createdBy: string | null): Promise<DataExchangeJob> {
    const row = await insertDataExchangeJob(this.db, { createdBy });
    emitDataExchangeJobChanged();
    return row!;
  }

  /** `pending → running`: stamp `startedAt`. */
  async markRunning(id: string): Promise<DataExchangeJob> {
    return this.updateAndEmit(id, { status: 'running', startedAt: new Date() });
  }

  /** Advance the progress counters / current-item readout. Caller throttles. */
  async updateProgress(id: string, p: ProgressUpdate): Promise<DataExchangeJob> {
    return this.updateAndEmit(id, {
      ...(p.filesTotal !== undefined ? { filesTotal: p.filesTotal } : {}),
      ...(p.bytesTotal !== undefined ? { bytesTotal: p.bytesTotal } : {}),
      ...(p.filesDone !== undefined ? { filesDone: p.filesDone } : {}),
      ...(p.bytesDone !== undefined ? { bytesDone: p.bytesDone } : {}),
      ...(p.currentItem !== undefined ? { currentItem: p.currentItem } : {}),
    });
  }

  /**
   * Terminal `ready`: record the staged archive location (VPS-local), the
   * attachments the archive lacks and the single terminal audit row,
   * atomically.
   */
  async markReady(
    id: string,
    archiveRef: string | null,
    missingFiles: MissingFile[],
    auditPayload: AuditFields,
  ): Promise<DataExchangeJob> {
    return this.terminalAndEmit(
      id,
      { status: 'ready', archiveRef, missingFiles, finishedAt: new Date() },
      { action: 'export_built', entityLabel: 'Export erstellt', payload: auditPayload },
    );
  }

  /**
   * Terminal `failed`: record the user's German reason and the single
   * terminal audit row, atomically.
   */
  async markFailed(id: string, errorDetail: string): Promise<DataExchangeJob> {
    return this.terminalAndEmit(
      id,
      { status: 'failed', errorDetail, finishedAt: new Date() },
      {
        action: 'export_failed',
        entityLabel: 'Export fehlgeschlagen',
        payload: { error: errorDetail },
      },
    );
  }

  /** Fetch a single job, or `null` if absent. */
  async get(id: string): Promise<DataExchangeJob | null> {
    const row = await findDataExchangeJob(this.db, id);
    return row ?? null;
  }

  /**
   * The `pending` or `running` job, or `null` — backs the one-active gate on
   * create (AC-331).
   */
  async active(): Promise<DataExchangeJob | null> {
    const [row] = await findUnfinishedDataExchangeJobs(this.db);
    return row ?? null;
  }

  /** Jobs whose archive is still staged; a create sweeps them first (AC-590). */
  async staged(): Promise<{ id: string; archiveRef: string }[]> {
    return findStagedDataExchangeJobs(this.db);
  }

  /** Most recently created job — what the Daten view shows. */
  async latest(): Promise<DataExchangeJob | null> {
    const row = await findLatestDataExchangeJob(this.db);
    return row ?? null;
  }

  /**
   * Apply a partial update, bump `updatedAt`, emit post-write, and return
   * the fresh row. Throws if `id` matched no row — a caller holding a job
   * id that has vanished is a bug, not a silent no-op.
   */
  private async updateAndEmit(id: string, patch: DataExchangeJobPatch): Promise<DataExchangeJob> {
    const row = await updateDataExchangeJob(this.db, id, { ...patch, updatedAt: new Date() });
    if (!row) throw new Error(`DataExchangeJobService: job ${id} not found`);
    emitDataExchangeJobChanged();
    return row;
  }

  /**
   * Apply a TERMINAL status patch and write the single `data_export` audit
   * row in ONE transaction, then emit post-commit. The two writes commit
   * together so a poller that observes the terminal status is guaranteed to
   * also see the audit row (AC-332). Throws (rolling back both) if `id`
   * matched no row.
   */
  private async terminalAndEmit(
    id: string,
    patch: DataExchangeJobPatch,
    audit: TerminalAuditRow,
  ): Promise<DataExchangeJob> {
    const row = await this.db.transaction(async (tx) => {
      const updated = await updateDataExchangeJob(tx, id, { ...patch, updatedAt: new Date() });
      if (!updated) throw new Error(`DataExchangeJobService: job ${id} not found`);
      // Constant envelope: a takeout terminal is a deployment-level event with
      // a `system` actor (actor_id NULL ⇒ actor_reason non-empty, the schema's
      // compound CHECK). `data_export` backs no physical table, so it sits
      // outside the single-write-path scan; `entity_id` is the (synthetic) job
      // id. Progress updates write none of this — only this terminal flip does.
      const auditRow = await insertAuditEntry(tx, {
        actorKind: 'system',
        actorId: null,
        actorReason: 'data_export',
        entityType: 'data_export',
        entityId: id,
        entityLabel: audit.entityLabel,
        action: audit.action,
        payload: audit.payload,
        ancestorEntityType: null,
        ancestorEntityId: null,
        correlationId: null,
      });
      return { updated, auditRow: auditRow! };
    });
    emitDataExchangeJobChanged();
    // Written outside `mutate()`, so dispatch by hand: the publisher's
    // subscribers emit `audit_changed` (AC-833).
    await dispatchAuditRows([toAuditLogRow(row.auditRow)]);
    return row.updated;
  }
}
