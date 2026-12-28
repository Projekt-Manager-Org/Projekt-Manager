/**
 * Application factory.
 *
 * Builds a Fastify instance with database connection, auth middleware,
 * and all route plugins registered.
 */

import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance } from 'fastify';
import type { Database } from './db/connection.js';
import { authRoutes } from './routes/auth.js';
import { projectRoutes } from './routes/projects.js';
import { customerRoutes } from './routes/customers.js';
import { userRoutes } from './routes/users.js';
import { workerRoutes } from './routes/workers.js';
import { exportJobRoutes } from './routes/export-jobs.js';
import { importJobRoutes } from './routes/import-jobs.js';
import { extractRoutes } from './routes/extract.js';
import { auditRoutes } from './routes/audit.js';
import { notificationRuleRoutes } from './routes/notification-rules.js';
import { pushSubscriptionRoutes } from './routes/push-subscriptions.js';
import { pushPublicRoutes } from './routes/push.js';
import { attachmentRoutes } from './routes/attachments.js';
import { projectMessageRoutes } from './routes/project-messages.js';
import { storageUsageRoutes } from './routes/storage-usage.js';
import { eventsRoutes } from './routes/events.js';
import { healthRoutes, type HealthDeps } from './routes/health.js';
import { invoiceRoutes } from './routes/invoices.js';
import { companyProfileRoutes } from './routes/company-profile.js';
import { configureSseBus } from './sse/bus.js';
import { emitAuditChanged } from './sse/emitters.js';
import { onAuditCommitted } from './services/audit-publisher.js';
import {
  registerNotificationPublisher,
  setNotificationPublisherLogger,
  whenPushesSent,
} from './services/notification-publisher.js';
import { noopPushDispatcher, type PushDispatcher } from './services/PushDispatcher.js';
import { WebPushDispatcher } from './services/WebPushDispatcher.js';
import { getEnv } from './config/env.js';
import type { VapidKeyMaterial } from './config/vapid.js';
import { installErrorHandler } from './error-handler.js';
import { withoutQueryParams } from './format-error-chain.js';
import { installUndefinedBodyGuard } from './undefined-body-guard.js';
import { installNoStoreDefault } from './no-store-default.js';

/**
 * Header of the generated OpenAPI document — the version it
 * declares, its `info` block, its `servers` list.
 *
 * Owned by `scripts/generate-openapi.ts`, which is the only caller and
 * the only place the values live: what the artifact says about itself is
 * a documentation decision, and this file ships in the production
 * bundle. Structurally a subset of the OpenAPI Document Object, declared
 * locally so the factory's signature does not depend on a
 * devDependency's types.
 */
export interface OpenApiDocOptions {
  openapi: string;
  info: {
    title: string;
    version: string;
    description: string;
    license: { name: string; identifier: string };
  };
  servers: { url: string }[];
}

export interface AppOptions {
  logger?: boolean;
  /**
   * Tests only: log into this sink instead of stdout, with the production
   * redaction and hook, at level `trace` — so a test sees every line, and
   * checks a line's level itself where the operator's `info` threshold
   * matters.
   */
  logStream?: { write(line: string): void };
  db?: Database;
  /** Set false to disable rate limiting (useful in tests). Defaults to true. */
  rateLimit?: boolean;
  /**
   * Pool + storage client the `/api/health` probe reports on. The route
   * is registered either way (see below); without these it answers 503
   * `degraded`.
   */
  health?: HealthDeps;
  /**
   * Web Push key material, resolved once by start.ts from the env the
   * feature manifest reports on (AC-230). Omitted → push runs as a no-op.
   */
  vapid?: VapidKeyMaterial | null;
  /**
   * When present, register `@fastify/swagger` in OpenAPI-collection mode
   * and publish this as the document's header. The plugin adds
   * no HTTP route and no UI (that would be `@fastify/swagger-ui`, not
   * registered here); it hooks `onRoute` to build an in-memory document
   * from each route's native `schema:` block, retrievable via
   * `app.swagger()`.
   *
   * Omitted by production (start.ts) and every test, so this changes
   * nothing about their behavior. A build-tooling seam, not dead code
   * (C-DEAD): its one caller, `scripts/generate-openapi.ts`, runs on
   * every CI run.
   *
   * The 3.1 target and the validity gate: docs/api/README.md § OpenAPI
   * Document.
   */
  openapi?: OpenApiDocOptions;
}

/**
 * Map resolved VAPID material to a dispatcher. `null` (push disabled, or
 * `vapid` omitted) → `noopPushDispatcher`. Logging lives in
 * `resolveVapidKeyMaterial`; this is a thin mapper.
 */
function pickPushDispatcher(material: VapidKeyMaterial | null): PushDispatcher {
  return material ? new WebPushDispatcher(material) : noopPushDispatcher;
}

/**
 * Return the scheme+host+port of `endpoint`, or `null` if it isn't a
 * parseable URL. Used by the CSP assembly to whitelist the object-storage
 * origin for presigned PUT / GET traffic without hard-coding the
 * hostname.
 */
function extractOrigin(endpoint: string | undefined): string | null {
  if (!endpoint) return null;
  try {
    return new URL(endpoint).origin;
  } catch {
    return null;
  }
}

type LogMethod = (this: unknown, ...args: unknown[]) => void;

/**
 * pino's `logMethod` hook: the values of a failed database call stay out of
 * the line (#1428). Not an `err` serializer: without a message of its own a
 * line repeats the error's as `msg`, which no serializer sees.
 */
function logWithoutQueryParams(this: unknown, args: unknown[], method: LogMethod): void {
  const [first, ...rest] = args;
  method.apply(this, [cleanLogArgument(first), ...rest]);
}

function cleanLogArgument(arg: unknown): unknown {
  if (arg instanceof Error) return withoutQueryParams(arg);
  if (typeof arg !== 'object' || arg === null || !('err' in arg)) return arg;
  return { ...arg, err: withoutQueryParams(arg.err) };
}

export function buildApp(opts: AppOptions = {}): FastifyInstance {
  // Redact paths that would otherwise leak credentials into structured
  // logs: any `Authorization` header, the `session` cookie on every
  // authenticated route, and the `confirmation_phrase` body field carried
  // by a destructive business-data import (override=true). Fastify's
  // default request serializer
  // does not log headers today, so this is defense-in-depth — a future
  // `req.log.info(request.headers, …)` would otherwise serialize them
  // verbatim.
  const REDACT_PATHS = [
    'req.headers.authorization',
    'req.headers.cookie',
    'req.body.confirmation_phrase',
  ];
  const loggerConfig = { redact: REDACT_PATHS, hooks: { logMethod: logWithoutQueryParams } };
  const logger = opts.logStream
    ? { ...loggerConfig, level: 'trace', stream: opts.logStream }
    : opts.logger === true
      ? loggerConfig
      : (opts.logger ?? false);
  // Read once, before the Fastify factory — `trustProxy` below needs it.
  const env = getEnv();
  const app = Fastify({
    logger,
    // Refuse a body field the route's schema does not define instead of
    // stripping it, Fastify's default (AC-516). A stripped
    // field answers 2xx for a write that never happened.
    ajv: { customOptions: { removeAdditional: false } },
    // Trust X-Forwarded-For only from the addresses that are actually the
    // reverse proxy: the pinned compose network subnet Caddy reaches the
    // app from (ADR-0008, docker-compose.yml `networks.default`). With
    // trustProxy: true, Fastify would believe any upstream, letting a
    // client spoof the rate-limit key or the log-visible IP outright.
    //
    // Unset ⇒ false ⇒ trust nothing, so `request.ip` is the socket peer.
    // That is correct for dev, which bypasses Caddy; in production
    // assertTrustedProxyInProduction() refuses to start without a value,
    // because the silent fallback would attribute every request to Caddy.
    //
    // This was `trustProxy: 1` until fastify 5.12.1 removed the numeric
    // hop-count form (GHSA-3m5p-2c4r-xxw2) — a hop count never validated
    // *which* peer connected, so a direct client could forge the header by
    // supplying enough hops. See consolidation review G F-4 for the
    // original single-hop intent, which this preserves by address instead.
    trustProxy: env.TRUSTED_PROXY_CIDRS ?? false,
  });

  // Global error handler — preserves 4xx HTTP statusCode and only
  // collapses 5xx-or-statusless errors to SERVER_ERROR. See
  // src/server/error-handler.ts.
  //
  // The not-found handler is mounted by the caller (start.ts for the
  // SPA fallback, the unit test directly), because Fastify rejects a
  // second setNotFoundHandler on the same prefix and start.ts needs
  // the SPA-vs-/api branch.
  installErrorHandler(app);

  // AC-516 for routes without a body schema (see the module).
  installUndefinedBodyGuard(app);

  // AC-789 (see the module).
  installNoStoreDefault(app);

  // Cookie parsing — registered before all other plugins so
  // request.cookies is available in every route and hook.
  app.register(cookie);

  // Security headers — CSP allows only same-origin resources,
  // HSTS enforces HTTPS, X-Frame-Options blocks framing.
  // The browser talks to object storage on a DIFFERENT origin — presigned
  // POST for uploads (`connect-src`) and presigned GET for thumbnails /
  // lightbox originals (`img-src`). Derive the storage origin from the
  // same env the client-side URL signer uses (STORAGE_PUBLIC_ENDPOINT in
  // production, STORAGE_ENDPOINT in dev), so the CSP auto-tracks
  // deployment topology. An unparseable / missing value collapses to
  // an empty list — CSP stays as strict as before.
  const storageOrigin = extractOrigin(env.STORAGE_PUBLIC_ENDPOINT ?? env.STORAGE_ENDPOINT);
  const storageSources = storageOrigin ? [storageOrigin] : [];
  app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        // The PWA service worker is registered from a same-origin URL
        // (`/sw.js`); no inline blob: workers are spawned. Kept tight
        // at `'self'` — if a future feature needs `blob:` workers,
        // re-add it deliberately rather than carrying it forward.
        workerSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        // `data:` is required by `@uploadcare/image-shrink`'s EXIF
        // orientation probe — it loads a tiny base64 JPEG into a hidden
        // `<img>` to detect whether the browser auto-rotates JPEGs from
        // EXIF Orientation. Without `data:`, the probe's load event
        // never fires, the library's internal Promise hangs, and photo
        // uploads stall (or get misclassified as non-JPEG, defeating
        // the EXIF-byte-splice guarantee that motivated the swap from
        // browser-image-compression). Eruda's toolbar / panel icons
        // are also data: PNG/SVG sprites, so this also unblocks the
        // mobile debug console.
        //
        // `blob:` is required by the same library's main path: after
        // the EXIF probe, `shrinkFile()` calls
        // `imageLoader(URL.createObjectURL(blob))` to decode the source
        // bytes into an `<img>` before drawing into the offscreen
        // canvas. Our own thumbnail encoder
        // (`src/domain/imagePipeline.ts`) does the same. Without
        // `blob:`, the browser blocks the resource, the `<img>` fires
        // `onerror` with "Failed to load image", and uploads fail at
        // the compression step — surfaced as "Bildbearbeitung
        // fehlgeschlagen" in the UI.
        //
        // Both schemes are helmet's own default for `img-src` and
        // widely accepted as low-risk: SVG loaded via `<img>` cannot
        // execute scripts, `data:` cannot initiate network requests,
        // and `blob:` URLs reference only bytes the same origin's JS
        // already created with `URL.createObjectURL`, so neither
        // scheme opens a cross-origin exfil channel.
        imgSrc: ["'self'", 'data:', 'blob:', ...storageSources],
        connectSrc: ["'self'", ...storageSources],
        fontSrc: ["'self'"],
        // PDF preview loads a same-origin `blob:` URL in an <iframe>.
        // Without `frame-src` set, the directive falls back to
        // `default-src 'self'`, which does NOT include the blob: scheme
        // — so the iframe is blocked and the user sees a blank modal.
        // Limit to 'self' + blob: so only our own origin and blobs we
        // authored can be framed.
        frameSrc: ["'self'", 'blob:'],
        // Chrome's built-in PDF viewer renders the PDF via an internal
        // <embed> element. With `object-src 'none'` the embed is blocked
        // and Chrome shows "This content is blocked. Contact the site
        // owner to fix the issue." — the exact error we hit on the PDF
        // preview path. `'self'` + blob: keeps third-party embeds out
        // while letting our own PDF blobs render.
        objectSrc: ["'self'", 'blob:'],
        frameAncestors: ["'none'"],
      },
    },
    hsts: {
      // 180 days — helmet's default. The previous value (2 years with
      // `preload: true`) was chosen with the browser HSTS preload list in
      // mind, but preload is a one-way commitment: removal from the list
      // takes months and requires a manual application. The project is
      // not yet ready for that commitment (LLM-generated code, not yet
      // independently audited — see ADR-0008). 180 days is long enough
      // that returning visitors always see HTTPS, short enough that a
      // future rollback is tractable. See #56 for the decision.
      maxAge: 15552000,
      includeSubDomains: true,
      preload: false,
    },
    frameguard: { action: 'deny' },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  });

  // CORS — same-origin SPA served by Fastify, reject all cross-origin
  // requests. origin:false means no Access-Control-Allow-Origin header
  // is sent, so browsers block cross-origin fetches.
  app.register(cors, {
    origin: false,
  });

  // Rate limiting — registered globally so individual routes can apply
  // overrides via route-level config. Disabled in tests to avoid flaky
  // failures from rapid sequential requests.
  if (opts.rateLimit !== false) {
    app.register(rateLimit, {
      global: false, // Only routes with explicit config are limited
    });
  }

  // OpenAPI document collection — see the `openapi` option's
  // doc comment above. Registered before the route plugins below so its
  // `onRoute` hook is attached before any route (including the ones
  // gated on `opts.db`) is added.
  if (opts.openapi) {
    // Lazy `import()` inside the branch, never a static top-level one:
    // the Dockerfile prunes devDependencies after the build, so a static
    // import would fail every production boot. Fastify's `register`
    // accepts a module promise.
    app.register(import('@fastify/swagger'), { openapi: opts.openapi });
  }

  // Liveness probe. Registered unconditionally — it is a public
  // production endpoint, so it must be part of the factory's route
  // surface no matter which dependencies a caller wires, or the
  // generated OpenAPI document omits it.
  app.register(healthRoutes(opts.health ?? null));

  if (opts.db) {
    const vapid = opts.vapid ?? null;

    app.register(authRoutes(opts.db));
    app.register(projectRoutes(opts.db));
    app.register(customerRoutes(opts.db));
    app.register(userRoutes(opts.db));
    app.register(workerRoutes(opts.db));
    app.register(exportJobRoutes(opts.db));
    app.register(importJobRoutes(opts.db));
    app.register(extractRoutes(opts.db));
    app.register(auditRoutes(opts.db));
    app.register(notificationRuleRoutes(opts.db));
    app.register(pushSubscriptionRoutes(opts.db));
    app.register(attachmentRoutes(opts.db));
    app.register(projectMessageRoutes(opts.db));
    app.register(storageUsageRoutes(opts.db));
    app.register(invoiceRoutes(opts.db));
    app.register(companyProfileRoutes(opts.db));
    // Wire the SSE bus singleton with the Fastify logger BEFORE registering
    // the route — otherwise the bus runs without a logger and the
    // structured output on subscriber-write failures is silently dead.
    // Same composition shape as registerNotificationPublisher below.
    configureSseBus({
      logger: {
        error: (ctx, msg) => app.log.error(ctx, msg),
      },
    });
    app.register(eventsRoutes(opts.db));
    // The VAPID public-key endpoint is unauthenticated (the public key
    // is public by design). Keeping it in its own plugin isolates it
    // from the authenticated push-subscriptions plugin's preHandler
    // hook — see routes/push.ts header for the encapsulation note.
    app.register(pushPublicRoutes(vapid?.publicKey ?? null));

    // Wire the notification publisher to the audit bus. Composition
    // happens AFTER the audit-publisher logger is set in start.ts, so
    // a throwing subscriber surfaces through that logger rather than
    // being swallowed (AC-183).
    setNotificationPublisherLogger(app.log);
    registerNotificationPublisher({ db: opts.db, dispatcher: pickPushDispatcher(vapid) });
    app.addHook('onClose', whenPushesSent);

    // Tell the SSE bus of every commit with audit rows, as `audit_changed`,
    // so the per-project ActivityFeed (and any future audit consumer)
    // refreshes on every mutation — not just the ones that bump the
    // parent project's `updatedAt`. The notification publisher is the
    // first subscriber and remains independent; the audit publisher
    // uses a Set for fan-out, so adding this second subscriber cannot
    // interfere with that path (ADR-0021).
    onAuditCommitted(() => {
      emitAuditChanged();
    });
  }

  return app;
}
