import { test, expect, type Page } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BufferSource, Input, MP4 } from 'mediabunny';
import sharp from 'sharp';
import { createProject, listAttachments, openProject } from './attachment-helpers';
import { STORAGE_STATES } from './storage-states';

/**
 * Uploads and what comes back, through the real image and video encoders, object storage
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

  // Read in the page: the photo's `blob:` URL exists only there.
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

test("#1639: the browser's own download of an opened photo works", async ({ page }) => {
  const picked = await photo(1200, 900);
  const shown = await uploadAndOpen(page, picked);

  // `Save image as` is out of a test's reach. Alt+click on a link to the same
  // address is the same kind of download: it too skips the Service Worker.
  await page
    .getByTestId('photo-lightbox')
    .locator('img')
    .evaluate((img: HTMLImageElement) => {
      const link = document.createElement('a');
      link.href = img.src;
      link.textContent = 'save';
      img.after(link);
    });
  const downloading = page.waitForEvent('download');
  await page.getByRole('link', { name: 'save', exact: true }).click({ modifiers: ['Alt'] });

  const download = await downloading;
  expect(fs.readFileSync(await download.path()).equals(shown)).toBe(true);
});

/** Read in the page: only its requests pass through the Service Worker. */
async function storedContent(page: Page, projectId: string, id: string): Promise<Buffer> {
  const base64 = await page.evaluate(async (url) => {
    const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  }, `/encrypted-storage/${projectId}/${id}.original`);
  return Buffer.from(base64, 'base64');
}

for (const [lost, fixture] of [
  ['picture', 'clip-undecodable.mp4'],
  ['sound', 'clip-undecodable-sound.mp4'],
] as const) {
  test(`AC-920: a video whose ${lost} the browser cannot decode is stored as picked, not without it`, async ({
    page,
  }) => {
    const projectId = await createProject(page.request, 'Video');
    await openProject(page, projectId);
    const clip = path.join(FIXTURES, fixture);

    await page.getByTestId('attachment-photo-input').setInputFiles(clip);

    await expect(page.getByTestId('attachment-thumbnail')).toBeVisible({ timeout: 30_000 });
    const [listed] = await listAttachments(page.request, projectId);
    const stored = await storedContent(page, projectId, listed!.id);
    expect(stored.equals(fs.readFileSync(clip))).toBe(true);
  });
}

test('AC-918: a large picture below the configured bitrate is shrunk too', async ({ page }) => {
  const projectId = await createProject(page.request, 'Video');
  await openProject(page, projectId);

  await page
    .getByTestId('attachment-photo-input')
    .setInputFiles(path.join(FIXTURES, 'clip-low-bitrate.mp4'));

  await expect(page.getByTestId('attachment-thumbnail')).toBeVisible({ timeout: 30_000 });
  const [listed] = await listAttachments(page.request, projectId);
  const stored = await storedContent(page, projectId, listed!.id);
  const input = new Input({ source: new BufferSource(stored), formats: [MP4] });
  const track = (await input.getPrimaryVideoTrack())!;
  expect([await track.getDisplayWidth(), await track.getDisplayHeight()]).toEqual([1280, 720]);
});

test('#1531: a video whose processing does not load is shrunk and uploaded once started again', async ({
  page,
}) => {
  const projectId = await createProject(page.request, 'Video');
  await openProject(page, projectId);
  const clip = path.join(FIXTURES, 'clip.mp4');
  await page.route('**/videoProcessing*', (route) => route.abort());

  await page.getByTestId('attachment-photo-input').setInputFiles(clip);

  const row = page.getByTestId('upload-failed-row');
  await expect(row).toContainText('Videobearbeitung konnte nicht geladen werden', {
    // The app can be reached, so it gives up after the third attempt (AC-832).
    timeout: 20_000,
  });
  await page.unroute('**/videoProcessing*');
  await row.getByRole('button', { name: 'Erneut versuchen' }).click();

  await expect(page.getByTestId('attachment-thumbnail')).toBeVisible({ timeout: 30_000 });
  const [listed] = await listAttachments(page.request, projectId);
  const stored = await storedContent(page, projectId, listed!.id);
  expect(stored.length).toBeLessThan(fs.statSync(clip).size);
});

/**
 * `fixtures/clip.mp4`, as a phone records one: 1080p held upright, with sound,
 * recording time and position, at 3.6 Mbit/s.
 */
test('AC-918, AC-919, AC-921: a video is shrunk with its time and position, and plays with sound', async ({
  page,
}) => {
  const projectId = await createProject(page.request, 'Video');
  await openProject(page, projectId);

  await page.getByTestId('attachment-photo-input').setInputFiles(path.join(FIXTURES, 'clip.mp4'));

  const thumbnail = page.getByTestId('attachment-thumbnail').locator('img');
  await expect
    .poll(() => thumbnail.evaluate((el: HTMLImageElement) => [el.naturalWidth, el.naturalHeight]), {
      timeout: 30_000,
    })
    .toEqual([180, 320]);
  // Neither blank nor wrongly rotated.
  const thumbnailFrame = await thumbnail.evaluate((el: HTMLImageElement) => {
    const canvas = document.createElement('canvas');
    [canvas.width, canvas.height] = [el.naturalWidth, el.naturalHeight];
    const context = canvas.getContext('2d')!;
    context.drawImage(el, 0, 0);
    const pixels = context.getImageData(0, 0, el.naturalWidth, el.naturalHeight).data;
    let opaque = 0;
    for (let i = 3; i < pixels.length; i += 4) if (pixels[i] === 255) opaque++;
    const redder = (y: number) => {
      const [red, , blue] = context.getImageData(el.naturalWidth / 4, y, 1, 1).data;
      return red! > blue!;
    };
    return {
      opaqueShare: opaque / (pixels.length / 4),
      edges: { upper: redder(5), lower: redder(el.naturalHeight - 5) },
    };
  });
  expect(thumbnailFrame).toEqual({ opaqueShare: 1, edges: { upper: false, lower: true } });
  await thumbnail.click();
  const video = page.getByTestId('photo-lightbox').locator('video');
  // Autoplay with sound may be refused; the click on the thumbnail allows it.
  await expect
    .poll(() =>
      video.evaluate((el: HTMLVideoElement & { webkitAudioDecodedByteCount: number }) => ({
        size: [el.videoWidth, el.videoHeight],
        played: el.currentTime > 0.2,
        sound: el.webkitAudioDecodedByteCount > 0 && !el.muted,
      })),
    )
    .toEqual({ size: [720, 1280], played: true, sound: true });
  await expect(page.getByTestId('photo-lightbox').getByRole('alert')).toBeHidden();
  // Upright: the clip's upper edge is cyan, its lower one red.
  const edges = await video.evaluate((el: HTMLVideoElement) => {
    const canvas = document.createElement('canvas');
    [canvas.width, canvas.height] = [el.videoWidth, el.videoHeight];
    const context = canvas.getContext('2d')!;
    context.drawImage(el, 0, 0);
    const redder = (y: number) => {
      const [red, , blue] = context.getImageData(el.videoWidth / 4, y, 1, 1).data;
      return red! > blue!;
    };
    return { upper: redder(20), lower: redder(el.videoHeight - 20) };
  });
  expect(edges).toEqual({ upper: false, lower: true });

  const [listed] = await listAttachments(page.request, projectId);
  const stored = await storedContent(page, projectId, listed!.id);
  const input = new Input({ source: new BufferSource(stored), formats: [MP4] });
  const track = (await input.getPrimaryVideoTrack())!;
  // The configured 2.5 Mbit/s, which an encoder meets only roughly.
  expect((await track.computePacketStats()).averageBitrate).toBeLessThan(3_000_000);
  expect((await input.getMetadataTags()).creationTime).toEqual(new Date('2026-05-04T08:15:30Z'));
  // The position as Android writes it.
  expect(stored.includes(Buffer.from('+52.5200+013.4050/'))).toBe(true);
});

test('#1661: a photo and a video picked without a connection arrive once it is back', async ({
  page,
  context,
}) => {
  const projectId = await createProject(page.request, 'Funkloch');
  await openProject(page, projectId);
  await context.setOffline(true);

  await page
    .getByTestId('attachment-photo-input')
    .setInputFiles(['clip.mp4', 'sample.jpg'].map((name) => path.join(FIXTURES, name)));

  await expect(page.getByTestId('uploads-wait')).toBeVisible();
  await expect(page.getByTestId('upload-failed-row')).toBeHidden();
  await context.setOffline(false);

  await expect(page.getByTestId('attachment-thumbnail')).toHaveCount(2, { timeout: 30_000 });
  await expect(page.getByTestId('upload-bar')).toBeHidden();
  expect(await listAttachments(page.request, projectId)).toHaveLength(2);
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
