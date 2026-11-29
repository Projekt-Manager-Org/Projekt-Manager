import { test, expect } from '@playwright/test';
import { BRANDING } from '../src/config/brandingConfig';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../src/test/seedAssumptions.js';

/**
 * Insecure connection banner — verifies the red warning bar appears
 * when the app is accessed via plain HTTP on a non-localhost address,
 * on the login page and on the signed-in shell (App.tsx renders each
 * separately), offers no way to dismiss it, and does NOT appear on
 * localhost. On localhost, it also checks the app shell the browser
 * installs (AC-743, AC-744).
 */

// Override the project's default storageState (which has the
// authenticated session from auth.setup.ts) — we need the login page.
test.use({ storageState: { cookies: [], origins: [] } });

/**
 * Non-localhost name that Chromium resolves to 127.0.0.1 — see
 * `INSECURE_HOST` in playwright.config.ts. The dev server is on loopback
 * only (#826), so the LAN IP is not an option.
 */
const INSECURE_HOST = 'insecure.test';

test.describe('AC-766: Insecure connection banner', () => {
  test('no banner and standard title on localhost', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByTestId('login-form')).toBeVisible();

    await expect(page.getByTestId('insecure-banner')).not.toBeVisible();
    // AC-743: the shell's identity reaches the browser only through the
    // `brand-app-shell` plugin, so this is where it is observable.
    // index.html ships `%APP_NAME%` / `%SHELL_THEME_COLOR%` rather than
    // literals — a failed injection renders the placeholder and fails
    // these, instead of coinciding with the default name.
    await expect(page).toHaveTitle(BRANDING.appName);
    await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute(
      'content',
      BRANDING.shell.themeColor,
    );
    // The dev middleware and the `<link rel="manifest">` target, which
    // no unit test can reach: a 404 here is a PWA that will not install.
    const manifest = await page.request.get('/manifest.webmanifest');
    expect(manifest.ok()).toBeTruthy();
    expect(await manifest.json()).toMatchObject({
      name: BRANDING.appName,
      short_name: BRANDING.shortName,
      theme_color: BRANDING.shell.themeColor,
    });
  });

  test('banner and title prefix on non-localhost HTTP', async ({ page }) => {
    // Swap the `localhost` host for INSECURE_HOST, keeping the port of
    // Playwright's isolated E2E server (playwright.config.ts webServer —
    // the only one that admits INSECURE_HOST).
    const { baseURL } = test.info().project.use;
    await page.goto(`http://${INSECURE_HOST}:${new URL(baseURL!).port}/`);
    await expect(page.getByTestId('login-form')).toBeVisible();

    const banner = page.getByTestId('insecure-banner');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('UNSICHERER MODUS');
    await expect(banner.getByRole('button')).toHaveCount(0);
    // AC-778: the tab title carries the prefix.
    await expect(page).toHaveTitle(/^UNSICHER – /);
  });

  test('banner stays on the signed-in shell over non-localhost HTTP', async ({ page }) => {
    const { baseURL } = test.info().project.use;
    await page.goto(`http://${INSECURE_HOST}:${new URL(baseURL!).port}/`);
    await page.getByTestId('login-username').fill(SEED_USERS.owner.username);
    await page.getByTestId('login-password').fill(SEED_DEFAULT_PASSWORD);
    await page.getByTestId('login-submit').click();
    await expect(page.getByTestId('kanban-board')).toBeVisible({ timeout: 15_000 });

    const banner = page.getByTestId('insecure-banner');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('UNSICHERER MODUS');
    await expect(banner.getByRole('button')).toHaveCount(0);
  });
});

// The installed app's shell, read where the browser reads it: the served
// page and the manifest it links. A test.step per [vis] AC.
test('walks the installed app ACs', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('login-form')).toBeVisible();

  await test.step('AC-744 the app can be installed, and every icon its manifest declares exists', async () => {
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
});
