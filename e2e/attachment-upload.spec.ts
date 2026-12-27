import { test, expect, type Page } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { createProject, listAttachments, openProject } from './attachment-helpers';
import { STORAGE_STATES } from './storage-states';

/**
 * Uploads and what comes back, through the real image encoder, object storage
 * and Service Worker; a reload during an upload. Refused, failed and otherwise
 * lost uploads are component tests (`UploadCta.test.tsx`).
 *
 * Runs under `chromium-mutating`: uploads persist rows and objects.
 */

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
/** The per-file cap [C] of architecture.md §12.2. */
const CAP = 1024 * 1024;

test.use({ storageState: STORAGE_STATES.owner });

test('AC-397, AC-416: a document is recorded as uploaded and downloads unchanged under its name', async ({
  page,
}) => {
  const name = 'Aufmaß Küche (2026).pdf';
  const content = Buffer.concat([
    fs.readFileSync(path.join(FIXTURES, 'sample.pdf')),
    crypto.randomBytes(100_000),
  ]);
  const projectId = await createProject(page.request, 'Dokument');
  await openProject(page, projectId);

  await page.getByLabel('Beschriftung').selectOption({ label: 'Aufmaß' });
  await page
    .getByTestId('attachment-binary-input')
    .setInputFiles({ name, mimeType: 'application/pdf', buffer: content });

  const rows = page.getByTestId('project-detail-binaries').getByRole('row');
  const row = rows.filter({ hasText: name });
  await expect(row).toBeVisible({ timeout: 15_000 });
  expect(await listAttachments(page.request, projectId)).toEqual([
    expect.objectContaining({
      fileName: name,
      mimeType: 'application/pdf',
      sizeBytes: content.length,
      label: 'aufmass',
    }),
  ]);

  // A second document, listed first: the download must be the chosen one.
  await page
    .getByTestId('attachment-binary-input')
    .setInputFiles(path.join(FIXTURES, 'sample.pdf'));
  await expect(rows.filter({ hasText: 'sample.pdf' })).toBeVisible({ timeout: 15_000 });

  const downloading = page.waitForEvent('download');
  await row.getByRole('button', { name: 'Herunterladen' }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe(name);
  expect(fs.readFileSync(await download.path()).equals(content)).toBe(true);
});

/** A JPEG with a position, and enough noise for `minBytes`. */
async function photo(width: number, height: number, minBytes = 0): Promise<Buffer> {
  // Noise in 4-pixel blocks: detail that survives the scaling, unlike single pixels.
  const [w, h] = [Math.ceil(width / 4), Math.ceil(height / 4)];
  const jpeg = await sharp(crypto.randomBytes(w * h * 3), {
    raw: { width: w, height: h, channels: 3 },
  })
    .modulate({ saturation: 0.3 })
    .linear(0.6, 90)
    .resize(width, height)
    .withExif({
      IFD0: { Make: 'e2e' },
      IFD3: {
        GPSLatitudeRef: 'N',
        GPSLatitude: '52/1 31/1 12/1',
        GPSLongitudeRef: 'E',
        GPSLongitude: '13/1 24/1 36/1',
      },
    })
    .jpeg({ quality: 90 })
    .toBuffer();
  expect(jpeg.length).toBeGreaterThan(minBytes);
  return jpeg;
}

/** Uploads one photo to a new project, opens it, and returns the content behind the full view. */
async function uploadAndOpen(page: Page, jpeg: Buffer): Promise<Buffer> {
  await openProject(page, await createProject(page.request, 'Foto'));
  await page
    .getByTestId('attachment-photo-input')
    .setInputFiles({ name: 'dach.jpg', mimeType: 'image/jpeg', buffer: jpeg });

  const width = (el: Element) => (el as HTMLImageElement).naturalWidth;
  const thumbnail = page.getByTestId('attachment-thumbnail').locator('img');
  // Decoded: the thumbnail is a readable image.
  await expect.poll(() => thumbnail.evaluate(width), { timeout: 30_000 }).toBeGreaterThan(0);
  await thumbnail.click();
  const full = page.getByTestId('photo-lightbox').locator('img');
  await expect.poll(() => full.evaluate(width)).toBeGreaterThan(0);

  // Read in the page: only its requests pass through the Service Worker.
  const base64 = await full.evaluate(async (el) => {
    const bytes = new Uint8Array(await (await fetch((el as HTMLImageElement).src)).arrayBuffer());
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  });
  return Buffer.from(base64, 'base64');
}

for (const [camera, width, height] of [
  ['a current phone', 4032, 3024],
  // Its size sits where the encoding library declines to scale by itself.
  ['an older phone', 3264, 2448],
  // Half its longest edge is the bound: it is below half the configured maximum.
  ['an old phone', 2200, 1650],
] as const) {
  test(`AC-829, AC-830: a photo of ${camera} over the cap is shrunk to fit, still large, with its position`, async ({
    page,
  }) => {
    const picked = await photo(width, height, CAP);

    const stored = await uploadAndOpen(page, picked);

    expect(stored.length).toBeLessThanOrEqual(CAP);
    const metadata = await sharp(stored).metadata();
    expect(Math.max(metadata.width, metadata.height)).toBeGreaterThanOrEqual(
      Math.min(1280, width / 2),
    );
    expect(metadata.exif).toEqual((await sharp(picked).metadata()).exif);
  });
}

test('AC-830: a small photo keeps its position', async ({ page }) => {
  const picked = await photo(1200, 900);

  const stored = await uploadAndOpen(page, picked);

  expect((await sharp(stored).metadata()).exif).toEqual((await sharp(picked).metadata()).exif);
});

test('#126: a photo with the Orientation tag as LONG keeps its metadata', async ({ page }) => {
  const picked = fs.readFileSync(path.join(FIXTURES, 'sample.jpg'));

  const stored = await uploadAndOpen(page, picked);

  expect((await sharp(stored).metadata()).exif).toEqual((await sharp(picked).metadata()).exif);
});

test('#1509: a reload during an upload leaves a notice naming the file', async ({ page }) => {
  const projectId = await createProject(page.request, 'Abgebrochen');
  // Never answered: the upload is still running when the page goes.
  await page.route('**/attachments/init', () => {});
  await openProject(page, projectId);
  const started = page.waitForRequest('**/attachments/init');
  await page
    .getByTestId('attachment-binary-input')
    .setInputFiles(path.join(FIXTURES, 'sample.pdf'));
  await started;
  const notice = page.getByTestId('unfinished-uploads');
  await expect(notice).toBeHidden();

  await page.reload();

  await expect(notice).toContainText('sample.pdf');
});
