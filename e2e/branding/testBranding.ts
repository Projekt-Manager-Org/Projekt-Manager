/**
 * Test branding for the e2e servers (#566).
 *
 * The repo ships no logo (ADR-0001), so without one the logo surfaces —
 * the header mark (AC-743, AC-745) and the invoice issuer block (AC-746)
 * — never render under test. The e2e servers configure this fixture as
 * `BRANDING.mark.logo`: the backend through `preload.ts`, the dev client
 * through `vite.e2e.config.ts`. It never enters `public/`, so no build
 * ships it.
 *
 * Off for demo recordings, which show the install as shipped
 * (`playwright.config.ts`).
 */

import { fileURLToPath } from 'node:url';

/** Served path, as a deployment would set `BRANDING.mark.logo`. */
export const TEST_LOGO_URL = '/brand/e2e-logo.png';

export const TEST_LOGO_FILE = fileURLToPath(new URL('./e2e-logo.png', import.meta.url));

/** 200x100 px: wider and taller than the invoice's 140x42 pt logo box. */
export const TEST_LOGO_SIZE = { width: 200, height: 100 } as const;

export const TEST_BRANDING_ENV = 'PM_E2E_TEST_BRANDING';

export function testBrandingEnabled(): boolean {
  return process.env[TEST_BRANDING_ENV] === '1';
}
