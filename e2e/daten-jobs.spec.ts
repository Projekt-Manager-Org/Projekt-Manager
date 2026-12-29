import fs from 'node:fs';
import { test, expect, type Locator, type Page } from '@playwright/test';
import { unzipSync } from 'fflate';
import { STRINGS } from '../src/config/strings.js';
import { expectByteText } from './byte-format';
import { STORAGE_STATES } from './storage-states';
import { createDatabase } from '../src/server/db/connection.js';

/**
 * E2E — the Daten view against the live server: what only the browser and the
 * server together can show (the download link, progress the server advances).
 * The view's states are pinned in the
 * component tests, the jobs in the integration tests.
 */

// The waits on a job allow up to 60 s each. The test budget sits above any
// single wait, so a hung job fails on the wait that names it.
test.describe.configure({ mode: 'serial', timeout: 120_000 });
test.use({ storageState: STORAGE_STATES.owner });

/** A data-exchange job row as `GET /api/export-jobs` returns it. */
interface JobRow {
  id: string;
  status: 'pending' | 'running' | 'ready' | 'failed';
  filesTotal: number;
  filesDone: number;
  bytesTotal: number;
  bytesDone: number;
  currentItem: string | null;
  errorDetail: string | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  archiveAvailable: boolean;
  missingFiles: { fileName: string; project: string }[];
}

/** The server's latest row: `page.request` bypasses `page.route`. */
async function latestJob(page: Page): Promise<JobRow | null> {
  const res = await page.request.get('/api/export-jobs');
  expect(res.ok(), `GET /api/export-jobs returned ${res.status()}`).toBe(true);
  return ((await res.json()) as { job: JobRow | null }).job;
}

async function readyAttachmentCount(): Promise<number> {
  const { pool } = createDatabase();
  try {
    const res = await pool.query(
      `SELECT count(*)::int AS n FROM attachments WHERE status = 'ready'`,
    );
    return (res.rows[0] as { n: number }).n;
  } finally {
    await pool.end();
  }
}

/** Follow a download link and return the names in the archive it delivers. */
async function downloadedEntries(page: Page, link: Locator): Promise<string[]> {
  const downloading = page.waitForEvent('download', { timeout: 60_000 });
  await link.click();
  const file = await (await downloading).path();
  return Object.keys(unzipSync(new Uint8Array(fs.readFileSync(file))));
}

/** Both halves of a `<done> / <total>` byte readout. */
async function expectByteCounts(readout: Locator, done: number, total: number): Promise<void> {
  await expect(async () => {
    const [shownDone, shownTotal] = (await readout.innerText()).split(' / ');
    expectByteText(shownDone!, done);
    expectByteText(shownTotal!, total);
  }).toPass({ timeout: 10_000 });
}

/**
 * Holds a running job at each progress update, so a test can compare the view
 * with the server's row in between. A job on the small seed otherwise ends
 * within milliseconds. The hold is a lock that a temporary trigger waits for.
 */
async function holdJobProgress() {
  const LOCK = 602;
  const { pool } = createDatabase();
  const holder = await pool.connect();
  const removeTrigger = () =>
    holder.query(`
      DROP TRIGGER IF EXISTS e2e_hold_job_progress ON data_exchange_job;
      DROP FUNCTION IF EXISTS e2e_hold_job_progress();
    `);
  await removeTrigger();
  await holder.query(`
    CREATE FUNCTION e2e_hold_job_progress() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(${LOCK}); RETURN NEW; END $$;
    CREATE TRIGGER e2e_hold_job_progress BEFORE UPDATE ON data_exchange_job
      FOR EACH ROW WHEN (NEW.files_done > OLD.files_done)
      EXECUTE FUNCTION e2e_hold_job_progress();
  `);
  await holder.query(`SELECT pg_advisory_lock(${LOCK})`);

  const untilHeld = () =>
    expect
      .poll(
        async () => {
          const res = await holder.query(
            `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = ${LOCK} AND NOT granted`,
          );
          return res.rowCount;
        },
        { message: 'the job reaches its next progress update', timeout: 60_000 },
      )
      .toBe(1);

  return {
    /** Let one progress update through; the job is then held at the next. */
    async advance() {
      await untilHeld();
      // The server drops an update that follows the last one within a second.
      await new Promise((resolve) => setTimeout(resolve, 1100));
      await holder.query(`SELECT pg_advisory_unlock(${LOCK})`);
      await holder.query(`SELECT pg_advisory_lock(${LOCK})`);
      await untilHeld();
    },
    async release() {
      try {
        await holder.query(`SELECT pg_advisory_unlock(${LOCK})`);
        await removeTrigger();
      } finally {
        holder.release();
        await pool.end();
      }
    },
  };
}

test('AC-586: a ready export downloads from the dialog and, after a page load, from the view', async ({
  page,
}) => {
  await page.goto('/daten');
  await page.getByTestId('data-export-button').click();
  await page.getByTestId('export-job-start').click();
  await expect(page.getByTestId('export-job-ready')).toBeVisible({ timeout: 60_000 });
  const link = page.getByTestId('export-job-download');
  expect(await downloadedEntries(page, link)).toContain('Übersicht.html');

  await page.reload();
  const inline = page.getByTestId('export-job-status').getByTestId('export-job-download');
  await expect(inline).toBeVisible();
  expect(await downloadedEntries(page, inline)).toContain('Übersicht.html');
});

test('AC-602: the view shows a running export’s progress as the server advances it', async ({
  page,
}) => {
  const files = await readyAttachmentCount();
  const hold = await holdJobProgress();
  try {
    expect((await page.request.post('/api/export-jobs')).status()).toBe(201);
    await hold.advance();

    const progress = page.getByTestId('export-job-progress');
    const expectProgress = async (row: JobRow) => {
      await expect(progress.getByTestId('export-job-progress-counter')).toHaveText(
        STRINGS.dataExchange.exportProgressCounter(row.filesDone, files),
      );
      await expectByteCounts(
        progress.getByTestId('export-job-progress-bytes'),
        row.bytesDone,
        row.bytesTotal,
      );
      await expect(progress.getByTestId('export-job-current-item')).toHaveText(
        STRINGS.dataExchange.exportProgressCurrentFile(row.currentItem!),
      );
    };

    // Opened mid-job, then advancing on the open page.
    await page.goto('/daten');
    const first = (await latestJob(page))!;
    expect(first).toMatchObject({ status: 'running', filesDone: 1 });
    await expectProgress(first);

    await hold.advance();
    const second = (await latestJob(page))!;
    expect(second.filesDone).toBeGreaterThan(first.filesDone);
    expect(second.bytesDone).toBeGreaterThan(first.bytesDone);
    await expectProgress(second);
  } finally {
    await hold.release();
  }
  // Leaves no export running for a later spec.
  await expect(page.getByTestId('export-job-download')).toBeVisible({ timeout: 60_000 });
});
