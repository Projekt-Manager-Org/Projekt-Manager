/**
 * Backend half of the test branding (`testBranding.ts`), loaded by
 * `dev:e2e:server` through `tsx --import` before `start.ts`.
 *
 * `logoAsset.ts` reads the configured logo from `public/brand/`, then
 * `dist/brand/`. The fixture goes to `dist/` — gitignored, and emptied
 * by every `vite build` — so it can never be committed or shipped.
 */

import { copyFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { BRANDING } from '../../src/config/brandingConfig.js';
import { DIST_ROOT } from '../../src/server/staticRoot.js';
import { TEST_LOGO_FILE, TEST_LOGO_URL, testBrandingEnabled } from './testBranding.js';

if (testBrandingEnabled()) {
  const target = path.join(DIST_ROOT, TEST_LOGO_URL);
  mkdirSync(path.dirname(target), { recursive: true });
  copyFileSync(TEST_LOGO_FILE, target);
  BRANDING.mark = { ...BRANDING.mark, logo: TEST_LOGO_URL };
}
