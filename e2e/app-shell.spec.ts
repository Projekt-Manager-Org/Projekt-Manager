import { test, expect } from '@playwright/test';

// The login page is what a user installs from.
test.use({ storageState: { cookies: [], origins: [] } });

test('AC-849: the system can be installed as an app', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('login-form')).toBeVisible();

  // Chrome's install criteria (web.dev/articles/install-criteria); the
  // headless browser's own install check reports nothing, even with no
  // manifest. The manifest is the one the page links, as Chromium parsed it.
  expect(await page.evaluate(() => window.isSecureContext), 'HTTPS or localhost').toBe(true);
  const cdp = await page.context().newCDPSession(page);
  const { url, errors, data } = await cdp.send('Page.getAppManifest');
  expect(data, 'the page links a manifest').toBeDefined();
  expect(errors).toEqual([]);
  const manifest = JSON.parse(data!) as {
    name?: string;
    short_name?: string;
    start_url?: string;
    display?: string;
    prefer_related_applications?: boolean;
    icons?: { src: string; sizes: string }[];
  };
  expect(manifest.name || manifest.short_name, 'name or short_name').toBeTruthy();
  expect(manifest.start_url, 'start_url').toBeTruthy();
  expect(['fullscreen', 'standalone', 'minimal-ui', 'window-controls-overlay']).toContain(
    manifest.display,
  );
  expect(manifest.prefer_related_applications ?? false).toBe(false);

  // Every declared icon decodes, at a size its entry declares; among
  // them a 192px and a 512px one.
  const sizes: string[] = [];
  for (const icon of manifest.icons ?? []) {
    const src = new URL(icon.src, url).href;
    const size = await page.evaluate(async (src) => {
      const img = new Image();
      img.src = src;
      await img.decode();
      return `${img.naturalWidth}x${img.naturalHeight}`;
    }, src);
    expect(icon.sizes.split(/\s+/), src).toContain(size);
    sizes.push(size);
  }
  expect(sizes).toEqual(expect.arrayContaining(['192x192', '512x512']));
});
