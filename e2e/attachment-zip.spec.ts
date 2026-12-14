import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { unzipSync } from 'fflate';
import { STRINGS } from '../src/config/strings';
import { STORAGE_STATES } from './storage-states';

/**
 * ZIP download of a project's attachments, all or a selection, streamed
 * to disk through the Service Worker (#1307).
 *
 * One fresh project holds more documents than one bulk-download request
 * may carry, and more bytes: 45 PDFs spread linearly from 1 KB to ~1 MB
 * (~22 MB), two whose names differ only in letter case, and three
 * photos. Each test reads what the browser saved.
 *
 * Runs under `chromium-mutating`, and in Firefox by opt-in
 * (`PLAYWRIGHT_RUN_FIREFOX=1`, playwright.config.ts).
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PDF = fs.readFileSync(path.resolve(__dirname, 'fixtures', 'sample.pdf'));
const JPG = path.resolve(__dirname, 'fixtures', 'sample.jpg');

const DOCUMENT_COUNT = 45;
const PHOTO_COUNT = 3;
/** Below the 1 MB per-file cap, so no upload is refused. */
const MAX_DOCUMENT_BYTES = 1_000_000;
/**
 * Per storage GET: 48 files take ~77 s, past the ~60 s a stock Firefox
 * lets an idle Service Worker run (30 s idle, 30 s extended). Neither
 * Playwright's Firefox nor a stock one with DevTools open stops the worker
 * without the page's keep-alive (checked manually, #1307), so this proves
 * a long download completes, not that the keep-alive is needed.
 */
const LONG_STORAGE_MS = 1_600;
const LONG_DOWNLOAD_MS = 60_000;
/** Per storage GET in the cancel test: the download is still running when cancelled. */
const SLOW_STORAGE_MS = 900;
/** The storage GET that fails partway: well into the download, in its first request. */
const FAILING_GET = 10;

interface Document {
  name: string;
  bytes: Buffer;
}

/** The sample PDF padded with random bytes, sizes spread linearly over 1 KB … ~1 MB. */
function documents(): Document[] {
  return Array.from({ length: DOCUMENT_COUNT }, (_, i) => {
    const size = Math.round(1_000 + (i / (DOCUMENT_COUNT - 1)) * (MAX_DOCUMENT_BYTES - 1_000));
    const name =
      i === 0
        ? 'Aufmaß Küche.pdf'
        : i === 1
          ? 'aufmaß küche.pdf'
          : `Dokument-${String(i).padStart(2, '0')}.pdf`;
    return { name, bytes: Buffer.concat([PDF, crypto.randomBytes(size - PDF.length)]) };
  });
}

const sha = (bytes: Uint8Array) => crypto.createHash('sha256').update(bytes).digest('hex');

interface Archive {
  names: string[];
  hashes: string[];
}

function readArchive(file: string): Archive {
  const names: string[] = [];
  const entries = unzipSync(fs.readFileSync(file), {
    filter: (entry) => {
      names.push(entry.name);
      return true;
    },
  });
  return { names, hashes: Object.values(entries).map(sha) };
}

interface Listed {
  id: string;
  fileName: string;
}

test.describe.serial('ZIP download of a project with many attachments', () => {
  test.use({ storageState: STORAGE_STATES.owner });
  // A download slowed past the Service Worker lifetime, plus reading the archive.
  test.setTimeout(180_000);

  const docs = documents();
  let projectId = '';
  let listed: Listed[] = [];

  test.beforeAll(async ({ browser }: { browser: Browser }) => {
    // 48 uploads at about a second each.
    test.setTimeout(240_000);
    const context = await browser.newContext({ storageState: STORAGE_STATES.owner });
    const page = await context.newPage();
    const stamp = Date.now();
    const customer = await page.request.post('/api/customers', {
      data: { name: `ZIP-Kunde ${stamp}` },
    });
    expect(customer.ok()).toBe(true);
    const project = await page.request.post('/api/projects', {
      data: {
        number: `ZIP-${stamp % 1_000_000_000}`,
        title: 'ZIP viele Anhänge',
        customerId: ((await customer.json()) as { id: string }).id,
      },
    });
    expect(project.ok()).toBe(true);
    projectId = ((await project.json()) as { id: string }).id;

    await openProject(page);
    const cta = page.getByTestId('project-detail-upload-cta');
    const binaryInput = cta.getByTestId('attachment-binary-input');
    for (const doc of docs) {
      await binaryInput.setInputFiles({
        name: doc.name,
        mimeType: 'application/pdf',
        buffer: doc.bytes,
      });
    }
    await cta.getByTestId('attachment-photo-input').setInputFiles(Array(PHOTO_COUNT).fill(JPG));
    await expect
      .poll(async () => (await listReady(page)).length, { timeout: 200_000 })
      .toBe(DOCUMENT_COUNT + PHOTO_COUNT);
    listed = await listReady(page);
    await context.close();
  });

  async function listReady(page: Page): Promise<Listed[]> {
    const res = await page.request.get(`/api/projects/${projectId}/attachments`);
    expect(res.ok()).toBe(true);
    const { data } = (await res.json()) as { data: Array<Listed & { status: string }> };
    return data.filter((a) => a.status === 'ready');
  }

  async function openProject(page: Page): Promise<void> {
    await page.goto(`/projects/${projectId}`);
    await expect(page.getByTestId('project-detail-page')).toBeVisible();
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  }

  /** An object-storage GET of an original (key as AttachmentService writes it). */
  const isAnyOriginal = (url: URL) =>
    url.pathname.includes(`/attachments/${projectId}/`) && url.pathname.endsWith('.orig');

  /**
   * Holds each storage GET back. Routed on the context: the page is
   * Service-Worker-controlled, so its requests pass through the SW.
   */
  async function slowStorage(context: BrowserContext, ms: number): Promise<void> {
    await context.route(isAnyOriginal, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      await route.continue();
    });
  }

  test('AC-804, AC-805: Alle herunterladen saves one archive of every attachment, names distinct ignoring case', async ({
    page,
  }) => {
    await openProject(page);
    await slowStorage(page.context(), LONG_STORAGE_MS);
    await expect(page.getByTestId('project-download-all')).toBeEnabled();

    const downloadPromise = page.waitForEvent('download', { timeout: 60_000 });
    await page.getByTestId('project-download-all').click();
    const download = await downloadPromise;
    const started = Date.now();

    expect(await download.failure()).toBeNull();
    // The slowdown took hold: the download outlived the worker's lifetime.
    expect(Date.now() - started).toBeGreaterThan(LONG_DOWNLOAD_MS);
    expect(download.suggestedFilename()).toMatch(/\.zip$/);
    const archive = readArchive(await download.path());
    expect(archive.names).toHaveLength(DOCUMENT_COUNT + PHOTO_COUNT);
    expect(new Set(archive.names.map((n) => n.toLowerCase())).size).toBe(archive.names.length);
    // Documents are stored as uploaded: every one is in the archive, byte for byte.
    expect(archive.hashes).toEqual(expect.arrayContaining(docs.map((d) => sha(d.bytes))));
    // Photos are re-encoded on upload (AC-404): three JPEG entries.
    const jpegs = archive.names.filter((n) => n.toLowerCase().endsWith('.jpg'));
    expect(jpegs).toHaveLength(PHOTO_COUNT);
  });

  test('AC-804: Auswahl als ZIP saves exactly the selection, past the bulk-download caps', async ({
    page,
  }) => {
    await openProject(page);
    const binaryList = page.getByTestId('project-detail-binaries');
    await binaryList.getByTestId('binary-select-all').check();
    const left = docs.slice(0, 2);
    for (const doc of left) {
      const id = listed.find((a) => a.fileName === doc.name)!.id;
      await binaryList.getByTestId(`binary-select-${id}`).uncheck();
    }

    const downloadPromise = page.waitForEvent('download', { timeout: 60_000 });
    await binaryList.getByTestId('binary-bulk-download').click();
    const download = await downloadPromise;

    expect(await download.failure()).toBeNull();
    const archive = readArchive(await download.path());
    const selected = docs.filter((d) => !left.includes(d));
    expect(archive.hashes.sort()).toEqual(selected.map((d) => sha(d.bytes)).sort());
  });

  test('AC-806, AC-807: a failure partway ends the download as failed and shows a German message', async ({
    page,
  }) => {
    await openProject(page);
    // Fails one storage GET once the download is under way.
    const started = page.waitForEvent('download', { timeout: 60_000 });
    let gets = 0;
    await page.context().route(isAnyOriginal, async (route) => {
      gets += 1;
      if (gets !== FAILING_GET) return route.continue();
      await started;
      await route.fulfill({ status: 500, body: 'storage down' });
    });

    await page.getByTestId('project-download-all').click();
    const download = await started;

    expect(await download.failure()).not.toBeNull();
    await expect(page.getByTestId('toast-error')).toContainText(
      STRINGS.attachments.zipDownloadFailed,
    );
  });

  test('AC-807: cancelling the download shows no error message', async ({ page }) => {
    await openProject(page);
    await slowStorage(page.context(), SLOW_STORAGE_MS);
    const downloadPromise = page.waitForEvent('download', { timeout: 60_000 });
    await page.getByTestId('project-download-all').click();
    const download = await downloadPromise;

    await download.cancel();

    expect(await download.failure()).toBe('canceled');
    // The page learns of the cancel on its next storage GET at the latest.
    await page.waitForTimeout(3 * SLOW_STORAGE_MS);
    await expect(page.getByTestId('toast-error')).toHaveCount(0);
  });
});
