/**
 * Data-exchange job repository — the `data_exchange_job` queries
 * (data-model.md §5.18). `DataExchangeJobService` owns the state machine,
 * the terminal audit row and the post-write emits.
 */

import { and, desc, eq, inArray, isNotNull, lt } from 'drizzle-orm';
import type { TransactionalDatabase } from '../db/connection.js';
import { dataExchangeJob } from '../db/schema.js';

export type DataExchangeJobRow = typeof dataExchangeJob.$inferSelect;
export type DataExchangeJobPatch = Partial<typeof dataExchangeJob.$inferInsert>;

const unfinished = inArray(dataExchangeJob.status, ['pending', 'running']);

export async function insertDataExchangeJob(
  db: TransactionalDatabase,
  values: { createdBy: string | null },
): Promise<DataExchangeJobRow | undefined> {
  const [row] = await db.insert(dataExchangeJob).values(values).returning();
  return row;
}

/** Apply `patch` to job `id`; return the updated row, or `undefined` when there is none. */
export async function updateDataExchangeJob(
  db: TransactionalDatabase,
  id: string,
  patch: DataExchangeJobPatch,
): Promise<DataExchangeJobRow | undefined> {
  const [row] = await db
    .update(dataExchangeJob)
    .set(patch)
    .where(eq(dataExchangeJob.id, id))
    .returning();
  return row;
}

export async function findDataExchangeJob(
  db: TransactionalDatabase,
  id: string,
): Promise<DataExchangeJobRow | undefined> {
  const [row] = await db.select().from(dataExchangeJob).where(eq(dataExchangeJob.id, id)).limit(1);
  return row;
}

export async function findLatestDataExchangeJob(
  db: TransactionalDatabase,
): Promise<DataExchangeJobRow | undefined> {
  const [row] = await db
    .select()
    .from(dataExchangeJob)
    .orderBy(desc(dataExchangeJob.createdAt))
    .limit(1);
  return row;
}

/** Every `pending` or `running` job, most recent first. */
export async function findUnfinishedDataExchangeJobs(
  db: TransactionalDatabase,
): Promise<DataExchangeJobRow[]> {
  return db
    .select()
    .from(dataExchangeJob)
    .where(unfinished)
    .orderBy(desc(dataExchangeJob.createdAt));
}

/**
 * The jobs that still hold a staged archive, only those finished before
 * `finishedBefore` when given (AC-589). Only a `ready` job ever holds one.
 */
export async function findStagedDataExchangeJobs(
  db: TransactionalDatabase,
  finishedBefore?: Date,
): Promise<{ id: string; archiveRef: string }[]> {
  const rows = await db
    .select({ id: dataExchangeJob.id, archiveRef: dataExchangeJob.archiveRef })
    .from(dataExchangeJob)
    .where(
      and(
        isNotNull(dataExchangeJob.archiveRef),
        finishedBefore && lt(dataExchangeJob.finishedAt, finishedBefore),
      ),
    );
  return rows.filter((r): r is { id: string; archiveRef: string } => r.archiveRef !== null);
}
