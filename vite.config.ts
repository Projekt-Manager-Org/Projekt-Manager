import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';
import { build as esbuildBuild } from 'esbuild';
import { execSync } from 'child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'path';
import { parseEnv } from 'node:util';
import { brandAppShell } from './src/build/brandAppShell.ts';
import { licenseNotices } from './src/build/licenseNotices.ts';

/**
 * Resolve the git short-SHA baked into the client bundle for the footer
 * version chip. Precedence:
 *   1. `$GIT_SHA` env (CI passes the commit SHA via the build-scan-smoke
 *      composite; Dockerfile forwards the build-arg into the build env).
 *   2. `git rev-parse --short=7 HEAD` for local `npm run build` outside
 *      a container.
 *   3. Empty string when neither is available (shallow CI checkout
 *      without git, container build without a .git directory, etc.) —
 *      the Footer renders nothing on the left in this case.
 *
 * Truncated to 7 chars here so `__APP_GIT_SHA__` is the display-ready
 * value; the Footer trims defensively but the canonical truncation is
 * here.
 *
 * Note (ADR-0011 build-once-promote): this is the build-time commit
 * SHA. The image `main` points at is built in the merge queue, so it
 * is the `main` commit itself; a PR run's image carries the PR tip.
 */
function resolveGitSha(): string {
  const fromEnv = process.env.GIT_SHA;
  if (fromEnv && fromEnv.length > 0) return fromEnv.slice(0, 7);
  try {
    return execSync('git rev-parse --short=7 HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim()
      .slice(0, 7);
  } catch {
    return '';
  }
}

/**
 * Strip data-testid attributes from JSX during production builds.
 * Prevents shipping a DOM map to production.
 */
function stripTestAttributes(): Plugin {
  return {
    name: 'strip-test-attributes',
    apply: 'build',
    transform(code, id) {
      if (!/\.[jt]sx$/.test(id)) return null;
      return {
        code: code.replace(/\s+data-testid(?:=(?:"[^"]*"|'[^']*'|\{[^}]*\}))?/g, ''),
        map: null,
      };
    },
  };
}

/**
 * Bundle the Service Worker entry (`src/sw/index.ts`) to `dist/sw.js`
 * via esbuild. The SW must be a single file — browsers don't resolve
 * ES module imports inside a classic worker, and a `type: 'module'`
 * worker has weaker browser coverage than we want for the push surface.
 *
 * Build mode: `closeBundle` runs after Vite's main bundle completes,
 * so the artifact lands alongside `dist/index.html` and the asset map.
 *
 * Dev mode: a middleware re-bundles on every `GET /sw.js` request
 * (esbuild is fast enough that HMR-style re-build is cheaper than
 * caching invalidation logic).
 *
 * Sourcemaps: kept on (private repo, helps debug push + decrypt paths).
 */
function buildServiceWorker(): Plugin {
  const esbuildOptions = {
    entryPoints: [path.resolve(import.meta.dirname, 'src/sw/index.ts')],
    bundle: true,
    format: 'iife' as const,
    target: 'es2022' as const,
    platform: 'browser' as const,
    minify: true,
    sourcemap: true,
  };

  return {
    name: 'build-service-worker',
    // No `apply` — both serve and build need this plugin. The per-mode
    // logic lives in `configureServer` (dev) and `closeBundle` (build);
    // the unused hook in the wrong mode is a no-op.
    configureServer(server) {
      server.middlewares.use('/sw.js', async (req, res, next) => {
        // Connect strips the mount prefix from `req.url`. The exact
        // `/sw.js` request leaves `req.url === '/'`; the sourcemap
        // sibling `/sw.js.map` arrives as `/.map`. Anything deeper
        // (e.g. a hypothetical `/sw.js/foo`) is not ours.
        if (req.method !== 'GET') return next();
        const wantMap = req.url === '/.map';
        if (req.url !== '/' && !wantMap) return next();
        try {
          const result = await esbuildBuild({
            ...esbuildOptions,
            // `outfile` (not written because `write: false`) gives
            // esbuild a path context so it splits the bundle into a
            // separate `.js` and `.js.map` instead of inlining the
            // sourcemap as a data URI; the middleware can then serve
            // each on its own URL.
            outfile: path.resolve(import.meta.dirname, 'dist/sw.js'),
            write: false,
          });
          const file = wantMap
            ? result.outputFiles?.find((f) => f.path.endsWith('.map'))
            : result.outputFiles?.find((f) => !f.path.endsWith('.map'));
          if (!file) {
            res.statusCode = 500;
            res.end('SW bundle produced no output');
            return;
          }
          res.setHeader(
            'content-type',
            wantMap ? 'application/json; charset=utf-8' : 'application/javascript; charset=utf-8',
          );
          res.setHeader('cache-control', 'no-cache');
          res.end(file.text);
        } catch (err) {
          res.statusCode = 500;
          res.end(`SW bundle failed: ${(err as Error).message}`);
        }
      });
    },
    async closeBundle() {
      await esbuildBuild({
        ...esbuildOptions,
        outfile: path.resolve(import.meta.dirname, 'dist/sw.js'),
      });
    },
  };
}

// Ports of this checkout (#1377). `PORT` counts only from the file: a tool
// that starts Vite may export its own port under that name.
const envFile = path.resolve(import.meta.dirname, '.env');
const dotenv = existsSync(envFile) ? parseEnv(readFileSync(envFile, 'utf8')) : {};
const devPort = process.env.VITE_DEV_PORT || dotenv.VITE_DEV_PORT;
const apiTarget = process.env.VITE_API_PROXY_TARGET || `http://localhost:${dotenv.PORT || 3000}`;

export default defineConfig({
  plugins: [
    react(),
    stripTestAttributes(),
    buildServiceWorker(),
    brandAppShell(),
    licenseNotices(),
  ],
  // `JSON.stringify` so Vite inlines the value as a string literal at
  // every `__APP_GIT_SHA__` reference (not an identifier). Resolved at
  // config-load time so the SHA is captured once per build, not per
  // module transform.
  define: {
    __APP_GIT_SHA__: JSON.stringify(resolveGitSha()),
  },
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, 'src'),
    },
  },
  // Force Vite to resolve and bundle all dependencies when the dev server
  // starts, rather than on the first browser request. Without this, the
  // first cold-start hit triggers "Re-optimizing dependencies" mid-test
  // and delays the landing view render by 10–15 s, causing flaky timeouts
  // in Playwright's auth setup (`e2e/auth.setup.ts`).
  optimizeDeps: {
    entries: ['index.html'],
  },
  // Sourcemaps for the main React bundle (private repo, helps debug
  // push + decrypt paths). Mirrors the SW esbuild sourcemap policy.
  build: {
    sourcemap: true,
  },
  server: {
    // Loopback only: the dev server is no security boundary, so it must
    // not be on the LAN (#826). Same address as the Fastify backend.
    host: '127.0.0.1',
    // Playwright overrides `VITE_DEV_PORT` / `VITE_API_PROXY_TARGET` to run
    // an isolated client + backend next to a developer's `npm run dev`; see
    // the `webServer` in playwright.config.ts.
    //
    // `strictPort`: on a taken port Vite would silently pick the next one,
    // and the expected URL would show another checkout's app.
    port: Number(devPort) || 5173,
    strictPort: true,
    proxy: {
      '/api': apiTarget,
    },
  },
});
