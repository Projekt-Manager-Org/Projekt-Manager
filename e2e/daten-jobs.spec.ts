import fs from 'node:fs';
import crypto from 'node:crypto';
import { test, expect, type Locator, type Page, type Route } from '@playwright/test';
import { unzipSync, zipSync } from 'fflate';
import {
  EXPECTED_RESTORE_PHRASE,
  SEED_DEFAULT_PASSWORD,
  SEED_USERS,
} from '../src/test/seedAssumptions.js';
import { STRINGS } from '../src/config/strings.js';
import { expectByteText, KIB } from './byte-format';
import { STORAGE_STATES } from './storage-states';
import { reseedAllStorageStates } from './auth-helpers';
import { createDatabase } from '../src/server/db/connection.js';
import { seed } from '../src/server/seed.js';
import { stagedArtifactPath } from '../src/server/services/takeout-staging.js';

/**
 * E2E — the Daten view against the live server: what only the browser and the
 * server together can show (the download link, progress the server advances,
 * the upload's offset across a page load). The view's states are pinned in the
 * component tests, the jobs in the integration tests.
 */

// The waits on a job allow up to 60 s each. The test budget sits above any
// single wait, so a hung job fails on the wait that names it.
test.describe.configure({ mode: 'serial', timeout: 120_000 });
test.use({ storageState: STORAGE_STATES.owner });

/**
 * The last test's import replaces the users, which ends every session. The
 * specs after this one reuse the shared `storageState` cookies and expect the
 * pristine seed: restore both.
 */
test.afterAll(async ({ browser }) => {
  // `process.env.DATABASE_URL` is the isolated e2e database (playwright.config.ts).
  const { db, pool } = createDatabase();
  try {
    await seed(db, { force: true });
  } finally {
    await pool.end();
  }
  await reseedAllStorageStates(browser);
});

/** A data-exchange job row as `GET /api/{export,import}-jobs` returns it. */
interface JobRow {
  id: string;
  kind: 'export' | 'import';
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
}

/** The server's latest row: `page.request` bypasses `page.route`. */
async function latestJob(page: Page, kind: JobRow['kind']): Promise<JobRow | null> {
  const res = await page.request.get(`/api/${kind}-jobs`);
  expect(res.ok(), `GET /api/${kind}-jobs returned ${res.status()}`).toBe(true);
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

async function pickImportFile(
  page: Page,
  file: { name: string; mimeType: string; buffer: Buffer },
): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('data-import-button').click();
  await (await chooser).setFiles(file);
}

async function confirmImport(page: Page): Promise<void> {
  await page.getByTestId('import-job-phrase-input').fill(EXPECTED_RESTORE_PHRASE);
  await page.getByTestId('import-job-start').click();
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
  expect(await downloadedEntries(page, link)).toContain('data.json');

  await page.reload();
  const inline = page.getByTestId('export-job-status').getByTestId('export-job-download');
  await expect(inline).toBeVisible();
  expect(await downloadedEntries(page, inline)).toContain('data.json');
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
    const first = (await latestJob(page, 'export'))!;
    expect(first).toMatchObject({ status: 'running', filesDone: 1 });
    await expectProgress(first);

    await hold.advance();
    const second = (await latestJob(page, 'export'))!;
    expect(second.filesDone).toBeGreaterThan(first.filesDone);
    expect(second.bytesDone).toBeGreaterThan(first.bytesDone);
    await expectProgress(second);
  } finally {
    await hold.release();
  }
  // The next test starts with no export running.
  await expect(page.getByTestId('export-job-download')).toBeVisible({ timeout: 60_000 });
});

function jobRow(kind: JobRow['kind'], status: JobRow['status'], p: Partial<JobRow>): JobRow {
  const now = new Date().toISOString();
  return {
    id: crypto.randomUUID(),
    kind,
    status,
    filesTotal: 0,
    filesDone: 0,
    bytesTotal: 0,
    bytesDone: 0,
    currentItem: null,
    errorDetail: null,
    createdAt: now,
    updatedAt: now,
    startedAt: now,
    finishedAt: null,
    archiveAvailable: false,
    ...p,
  };
}

test('AC-451: Export and Import progress byte counts are shown in powers of 1024', async ({
  page,
}) => {
  // Each tier and its boundaries on exact values the live jobs cannot
  // reach, then fractional KB values, whose rounding mode is open.
  let exportLatest: JobRow;
  let importLatest: JobRow;
  await page.route('**/api/export-jobs', (route) => route.fulfill({ json: { job: exportLatest } }));
  await page.route('**/api/import-jobs', (route) => route.fulfill({ json: { job: importLatest } }));
  for (const [done, total, text] of [
    [1023, KIB, '1023 B / 1 KB'],
    [1023 * KIB, KIB ** 2, '1023 KB / 1,00 MB'],
    [1.5 * KIB ** 2, 2.25 * KIB ** 3, '1,50 MB / 2,25 GB'],
    [1500, 2.5 * KIB, null],
  ] as const) {
    exportLatest = jobRow('export', 'running', {
      filesTotal: 2,
      bytesTotal: total,
      bytesDone: done,
      currentItem: 'Rechnung.pdf',
    });
    importLatest = jobRow('import', 'pending', { bytesTotal: total, bytesDone: done });
    await page.goto('/daten');
    for (const id of ['export-job-progress-bytes', 'import-job-upload-bytes']) {
      const readout = page.getByTestId(id);
      if (text) await expect(readout).toHaveText(text);
      else await expectByteCounts(readout, done, total);
    }
  }
});

/**
 * A valid zip of exactly 10 MiB with no `data.json`: its import fails and
 * changes nothing (AC-593). It spans two upload chunks, so an upload can stop
 * between them.
 */
const UPLOAD_ARCHIVE_BYTES = 10 * KIB ** 2;
function uploadArchive(): { name: string; mimeType: string; buffer: Buffer } {
  const zip = (filler: number) =>
    Buffer.from(zipSync({ 'filler.bin': [new Uint8Array(filler), { level: 0 }] }));
  const buffer = zip(UPLOAD_ARCHIVE_BYTES - zip(0).byteLength);
  expect(buffer.byteLength).toBe(UPLOAD_ARCHIVE_BYTES);
  return { name: 'teil-archiv.zip', mimeType: 'application/zip', buffer };
}

test('an import’s upload', async ({ page }) => {
  // The chunk requests wait here until the test sends or drops them.
  const chunks: Array<{ offset: number; route: Route }> = [];
  await page.route('**/api/import-jobs/*/archive', async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    chunks.push({ offset: Number(route.request().headers()['upload-offset']), route });
  });
  const uploadBytes = page.getByTestId('import-job-upload-bytes');
  const archive = uploadArchive();
  let stopped: JobRow;

  await test.step('AC-602: its progress advances while the view is open', async () => {
    await page.goto('/daten');
    await pickImportFile(page, archive);
    await confirmImport(page);
    await expect.poll(() => chunks.length).toBe(1);
    await expectByteCounts(uploadBytes, 0, UPLOAD_ARCHIVE_BYTES);

    await chunks[0]!.route.continue();
    await expect.poll(() => chunks.length).toBe(2);
    stopped = (await latestJob(page, 'import'))!;
    expect(stopped.status).toBe('pending');
    expect(stopped.bytesDone, 'the first chunk landed').toBeGreaterThan(0);
    await expectByteCounts(uploadBytes, stopped.bytesDone, UPLOAD_ARCHIVE_BYTES);
  });

  await test.step('AC-609: picking the archive again after a page load continues it where the server stopped', async () => {
    await chunks[1]!.route.abort();
    await page.goto('/daten');
    // The re-opened view shows how far the upload got (AC-602).
    await expectByteCounts(uploadBytes, stopped.bytesDone, UPLOAD_ARCHIVE_BYTES);
    await page.getByTestId('import-job-close').click();

    await pickImportFile(page, archive);
    await confirmImport(page);
    await expect.poll(() => chunks.length).toBe(3);
    expect(chunks[2]!.offset).toBe(stopped.bytesDone);

    // The server goes on to check the archive, which it keeps until the TTL.
    await chunks[2]!.route.continue();
    await expect(page.getByTestId('import-job-error')).toBeVisible({ timeout: 60_000 });
    expect(await latestJob(page, 'import')).toMatchObject({ id: stopped.id, status: 'failed' });
    const received = stagedArtifactPath(process.env.TAKEOUT_STAGING_DIR!, 'import', stopped.id);
    expect(fs.readFileSync(received).equals(archive.buffer), 'the archive arrived whole').toBe(
      true,
    );
  });
});

// Last: its import ends every session, the shared `storageState` ones included.
test('AC-602: the view shows a running restore’s progress as the server advances it', async ({
  page,
}) => {
  const files = await readyAttachmentCount();
  expect((await page.request.post('/api/export-jobs')).status()).toBe(201);
  await expect
    .poll(async () => (await latestJob(page, 'export'))?.status, { timeout: 60_000 })
    .toBe('ready');
  const exported = (await latestJob(page, 'export'))!;
  const archive = await page.request.get(`/api/export-jobs/${exported.id}/download`);
  expect(archive.ok()).toBe(true);

  const hold = await holdJobProgress();
  try {
    await page.goto('/daten');
    // The failed import above.
    await page.getByTestId('import-job-error-close').click();
    await pickImportFile(page, {
      name: 'archiv.zip',
      mimeType: 'application/zip',
      buffer: await archive.body(),
    });
    await confirmImport(page);

    // The import replaced the users; the owner signs in again with the
    // password the archive restored.
    await expect(page.getByTestId('login-username')).toBeVisible({ timeout: 60_000 });
    await hold.advance();
    await page.getByTestId('login-username').fill(SEED_USERS.owner.username);
    await page.getByTestId('login-password').fill(SEED_DEFAULT_PASSWORD);
    await page.getByTestId('login-submit').click();

    const restoring = page.getByTestId('import-job-processing');
    const expectProgress = async (row: JobRow) => {
      await expect(restoring.getByTestId('import-job-processing-counter')).toHaveText(
        STRINGS.dataExchange.importProgressCounter(row.filesDone, files),
      );
      await expect(restoring.getByTestId('import-job-current-item')).toHaveText(
        STRINGS.dataExchange.importProgressCurrentFile(row.currentItem!),
      );
    };

    await expect(restoring).toBeVisible({ timeout: 60_000 });
    const first = (await latestJob(page, 'import'))!;
    expect(first).toMatchObject({ status: 'running', filesDone: 1 });
    await expectProgress(first);

    await hold.advance();
    const second = (await latestJob(page, 'import'))!;
    expect(second.filesDone).toBeGreaterThan(first.filesDone);
    await expectProgress(second);
  } finally {
    await hold.release();
  }
  await expect(page.getByTestId('import-job-summary')).toBeVisible({ timeout: 60_000 });
});
