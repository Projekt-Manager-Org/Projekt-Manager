/**
 * The e2e dev server: `vite.config.ts` plus the client half of the test
 * branding (`e2e/branding/testBranding.ts`). Serve-only — a build never
 * loads this file.
 */

import { readFileSync } from 'node:fs';
import { mergeConfig, type Plugin } from 'vite';
import base from './vite.config';
import { TEST_LOGO_FILE, TEST_LOGO_URL, testBrandingEnabled } from './e2e/branding/testBranding';

function testBranding(): Plugin {
  return {
    name: 'e2e-test-branding',
    apply: 'serve',
    transform(code, id) {
      if (!id.endsWith('/src/config/brandingConfig.ts')) return null;
      return {
        code: `${code}\nBRANDING.mark = { ...BRANDING.mark, logo: ${JSON.stringify(TEST_LOGO_URL)} };\n`,
        map: null,
      };
    },
    configureServer(server) {
      server.middlewares.use(TEST_LOGO_URL, (_req, res) => {
        res.setHeader('Content-Type', 'image/png');
        res.end(readFileSync(TEST_LOGO_FILE));
      });
    },
  };
}

export default mergeConfig(base, { plugins: testBrandingEnabled() ? [testBranding()] : [] });
