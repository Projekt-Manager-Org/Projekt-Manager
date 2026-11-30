import { test, expect, type Page } from '@playwright/test';
import { BRANDING } from '../src/config/brandingConfig';
import { STORAGE_STATES } from './storage-states';
import { TEST_LOGO_SIZE, TEST_LOGO_URL } from './branding/testBranding';

/**
 * The app shell: the served page, the manifest it links and the header,
 * under the test branding's logo (`branding/testBranding.ts`). A
 * test.step per [vis] AC.
 */

const PHONE = { width: 375, height: 800 };

const BRANDING_MODULE = '**/src/config/brandingConfig.ts*';

/** Differs from the shipped accent in both themes. */
const TEST_ACCENT = { light: '#9d174d', dark: '#f9a8d4' };

function rgb(hex: string): string {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return `rgb(${r}, ${g}, ${b})`;
}

/**
 * Serves `brandingConfig.ts` with `accent` in place of the shipped value,
 * so the page boots with it the way a deployment's own value does.
 */
async function bootWithAccent(page: Page, accent: typeof TEST_ACCENT): Promise<void> {
  await page.route(BRANDING_MODULE, async (route) => {
    const response = await route.fetch();
    const body = `${await response.text()}\nBRANDING.accent = ${JSON.stringify(accent)};\n`;
    await route.fulfill({ response, body });
  });
}

function css(page: Page, testId: string, property: string): Promise<string> {
  return page
    .getByTestId(testId)
    .evaluate((el, property) => getComputedStyle(el).getPropertyValue(property), property);
}

test.describe('signed out', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('walks the installed app ACs', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByTestId('login-form')).toBeVisible();

    // AC-743's login and install surfaces; the signed-in walk completes it.
    await test.step('the login screen and its manifest carry the shell branding', async () => {
      // index.html ships `%APP_NAME%` / `%SHELL_THEME_COLOR%` rather than
      // literals — a failed injection renders the placeholder and fails
      // these, instead of coinciding with the default name.
      await expect(page).toHaveTitle(BRANDING.appName);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(BRANDING.appName);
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
        background_color: BRANDING.shell.backgroundColor,
      });
    });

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
});

test.describe('signed in', () => {
  test.use({ storageState: STORAGE_STATES.owner });

  test('walks the branded header ACs', async ({ page }) => {
    const desktop = page.viewportSize()!;
    const header = page.getByTestId('header');
    const logo = header.getByTestId('brand-mark-logo');
    const fallback = header.getByTestId('brand-mark-fallback');

    await test.step('AC-743 the wordmark, footer line and logo show at every width', async () => {
      await page.goto('/projects');
      await expect(page.getByTestId('header-app-name')).toContainText(BRANDING.appName);
      await expect(page.locator('footer')).toContainText(BRANDING.footerBrandLine);
      for (const size of [desktop, PHONE]) {
        await page.setViewportSize(size);
        await expect(logo, `${size.width}px`).toBeVisible();
        await expect(logo).toHaveAttribute('src', TEST_LOGO_URL);
        expect(await logo.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(
          TEST_LOGO_SIZE.width,
        );
        await expect(fallback).toHaveCount(0);
      }
      await page.setViewportSize(desktop);
      // The invoice surface is AC-746's step in `invoices.spec.ts`.
    });

    await test.step('AC-745 a logo that fails to load leaves the header as with none', async () => {
      await page.route(`**${TEST_LOGO_URL}`, (route) => route.abort());
      try {
        await page.reload();
        await expect(page.getByTestId('header-app-name')).toBeVisible();
        await expect(logo).toHaveCount(0);
        // With no logo the generic mark stands in for the wordmark below
        // 900px only (`BrandMark.module.css`).
        await expect(fallback).toBeHidden();
        await page.setViewportSize(PHONE);
        await expect(fallback).toBeVisible();
        await expect(fallback.locator('rect')).toHaveCount(4);
        const fills = await fallback
          .locator('rect')
          .evaluateAll((rects) => rects.map((r) => r.getAttribute('fill')));
        expect(fills).toEqual([BRANDING.mark.bg, ...BRANDING.mark.bars]);
      } finally {
        await page.setViewportSize(desktop);
        await page.unroute(`**${TEST_LOGO_URL}`);
      }
    });

    await test.step('AC-114 a changed accent reaches every accent surface, in both themes', async () => {
      const customers = (await (await page.request.get('/api/customers')).json()) as {
        customers: { id: string; phone?: string | null }[];
      };
      const projects = (await (await page.request.get('/api/projects?limit=100')).json()) as {
        data: { id: string; customerId: string | null }[];
      };
      const withPhone = new Set(customers.customers.filter((c) => c.phone).map((c) => c.id));
      const linked = projects.data.find((p) => p.customerId && withPhone.has(p.customerId));
      expect(linked, 'a seeded project whose customer has a phone link').toBeDefined();

      await bootWithAccent(page, TEST_ACCENT);
      try {
        for (const scheme of ['light', 'dark'] as const) {
          const expected = rgb(TEST_ACCENT[scheme]);
          expect(expected, 'differs from the shipped accent').not.toBe(
            rgb(BRANDING.accent[scheme]),
          );
          await page.emulateMedia({ colorScheme: scheme });

          await page.goto('/projects');
          await expect(page.getByTestId('project-create-button')).toBeVisible();
          const html = expect(page.locator('html'));
          if (scheme === 'dark') await html.toHaveAttribute('data-theme', 'dark');
          else await html.not.toHaveAttribute('data-theme', 'dark');

          // Primary action.
          await expect
            .poll(() => css(page, 'project-create-button', 'background-color'), { message: scheme })
            .toBe(expected);
          // Selection highlight: the active navigation entry.
          await expect
            .poll(() => css(page, 'view-toggle-projekte', 'background-color'), { message: scheme })
            .toBe(expected);
          // Focus ring.
          const sort = page.getByTestId('project-sort-number');
          await sort.focus();
          expect(await sort.evaluate((el) => el.matches(':focus-visible'))).toBe(true);
          await expect
            .poll(() => css(page, 'project-sort-number', 'outline-color'), { message: scheme })
            .toBe(expected);
          // Form input indicator: a focused input's border.
          await page.getByTestId('project-search').focus();
          await expect
            .poll(() => css(page, 'project-search', 'border-top-color'), { message: scheme })
            .toBe(expected);

          // Link.
          await page.goto(`/projects/${linked!.id}`);
          await expect(page.getByTestId('project-detail-customer-phone')).toBeVisible();
          await expect
            .poll(() => css(page, 'project-detail-customer-phone', 'color'), { message: scheme })
            .toBe(expected);
        }
      } finally {
        await page.unroute(BRANDING_MODULE);
      }
    });
  });
});
