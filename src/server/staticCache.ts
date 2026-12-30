/**
 * Static-asset serving for the Vite build: the `@fastify/static`
 * registration and the Cache-Control policy it applies.
 *
 * Both live here so the production wiring is one importable unit:
 * `start.ts` and the tests register through `registerStaticAssets`
 * instead of each restating the plugin options.
 *
 * Tiers (applied by `staticCacheControl`):
 *   - /assets/*           → 1 year immutable (Vite content-hashes filenames)
 *   - index.html, sw.js   → no-cache (must revalidate so updates propagate)
 *   - everything else     → 1 day (icons, favicon, manifest, theme-init.js, licenses.txt)
 *
 * index.html pins the hashed asset names, so caching it would defeat the
 * 1-year immutable bundle policy. sw.js controls push and notification
 * behavior; browsers cap SW max-age at 24h regardless, but no-cache makes
 * deploys propagate as soon as the next page navigation revalidates.
 *
 * Without this, every static file inherits the global `no-store`
 * (`no-store-default.ts`, AC-789), and every page load and PWA install
 * re-downloads every asset.
 */
import fastifyStatic from '@fastify/static';
import type { FastifyInstance } from 'fastify';

export function staticCacheControl(filePath: string): string {
  if (filePath.includes('/assets/')) {
    return 'public, max-age=31536000, immutable';
  }
  if (filePath.endsWith('/index.html') || filePath.endsWith('/sw.js')) {
    return 'no-cache';
  }
  return 'public, max-age=86400';
}

/**
 * Mount the built SPA at the app root.
 *
 * `wildcard: false` leaves unrouted paths to the SPA-aware not-found
 * handler (`installSpaAwareNotFoundHandler`), which reaches `index.html`
 * via `reply.sendFile` — that path runs through the same `setHeaders`
 * callback, so the SPA shell keeps its `no-cache`.
 *
 * `cacheControl: false` declares that `setHeaders` owns the header. It is
 * belt-and-braces, not load-bearing — `setHeaders` runs after the
 * send-derived headers, so our value wins either way — but that ordering
 * is an upstream implementation detail, so state the intent explicitly.
 *
 * `setHeaders` receives a `FastifyReply`, not a raw `http.ServerResponse`;
 * `reply.header()` is the setter.
 *
 * **The one route registration outside `buildApp()`.** With
 * `wildcard: false`, `@fastify/static` globs `root` at registration time
 * and registers a HEAD+GET pair per built file, plus the index routes —
 * on the instance `buildApp()` returned, from `start.ts`, in production
 * only. So the generated OpenAPI document does not describe
 * them, and the completeness rule below is disabled for this one call
 * rather than silently not matching it.
 *
 * The exception is bounded and stays that way: these are the compiled
 * SPA's own assets under a filesystem root, never API surface. Anything
 * a client calls belongs in `src/server/routes/` behind the factory.
 */
export async function registerStaticAssets(app: FastifyInstance, root: string): Promise<void> {
  // eslint-disable-next-line no-restricted-syntax -- static assets, not API surface; see above
  await app.register(fastifyStatic, {
    root,
    wildcard: false,
    cacheControl: false,
    setHeaders: (reply, filePath) => {
      reply.header('Cache-Control', staticCacheControl(filePath));
    },
  });
}
