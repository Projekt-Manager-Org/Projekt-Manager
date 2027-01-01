/**
 * Centralized server configuration constants.
 *
 * All policy-level values that were previously scattered across route handlers
 * and service modules live here. Environment-dependent values are resolved
 * via getEnv() at call time — never from process.env at import time, because
 * that bypass let NODE_ENV be read from the raw env even after env.ts
 * validated a different value (consolidation review C-3).
 */

import { getEnv } from './env.js';

// --- Authentication & Sessions -----------------------------------------------

export const AUTH_CONFIG = {
  /**
   * The hour, in Germany, at which every session ends (AC-39) [C]. At night,
   * so that nobody is signed out in the middle of work.
   */
  sessionEndHour: 3,

  /**
   * Pre-computed bcrypt hash used to equalise timing when user is not found.
   * The actual plaintext is irrelevant — we only need bcrypt to burn the same
   * CPU time as a real comparison.
   */
  dummyHash: '$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy',
} as const;

/**
 * Whether to set the `Secure` flag on session cookies.
 *
 * Production (always behind TLS) → true. Development and test → false.
 *
 * Reads from the validated env (env.ts) — requires validateEnvRuntime()
 * to have been called first (start.ts does this before buildApp()). Tests
 * use startApp() in api-helpers.ts which also calls validateEnvRuntime().
 */
export function getCookieSecure(): boolean {
  const env = getEnv();
  return env.NODE_ENV === 'production';
}

// --- Rate Limiting -----------------------------------------------------------

/**
 * Rate limits.
 *
 * Returned by a function (not a module-level const) so the env read
 * happens at call time — consistent with getCookieSecure() and the
 * file-level rule that process.env is never read at import time.
 *
 * Login limit default is environment-aware:
 *   - production (NODE_ENV=production): 5/min — tight anti-spraying guard.
 *   - dev/test: 30/min — Playwright E2E and manual dev flows log in
 *     with many fresh browser contexts; 5/min throttles the suite.
 * `LOGIN_RATE_LIMIT_MAX` overrides both, for operators that want a
 * different floor or ceiling without rebuilding.
 *
 * Reads the override and NODE_ENV via `getEnv()` — the schema validates
 * `LOGIN_RATE_LIMIT_MAX` as a positive integer or unset, so an invalid
 * value crashes the app at boot rather than silently falling back to the
 * default (a misconfigured ceiling is an operator-facing fault, not a
 * runtime fallback). NODE_ENV defaults to 'production' in the schema so
 * a missing var still gets the tighter anti-spraying ceiling.
 */
export function getRateLimit() {
  const env = getEnv();
  const defaultMax = env.NODE_ENV === 'production' ? 5 : 30;
  const loginRateMax = env.LOGIN_RATE_LIMIT_MAX ?? defaultMax;
  return {
    /** Login endpoint. */
    login: { max: loginRateMax, timeWindow: '1 minute' as const },

    /** Password change endpoint. */
    passwordChange: { max: 5, timeWindow: '1 minute' as const },

    /**
     * Push subscription mutations (POST / DELETE). Enough headroom for
     * normal browser behaviour (re-subscribe on rotation, a handful of
     * devices) without allowing bulk enumeration.
     */
    subscriptionMutate: { max: 20, timeWindow: '1 minute' as const },
  };
}

// --- Invoices ----------------------------------------------------------------

/**
 * Invoice lock period in days (AC-710, architecture.md §12.2): the
 * per-object Compliance lock on every invoice document; 0 writes none.
 *
 * Default is environment-aware: 3650 in production — defense in depth
 * against the application's own unreliability, not a retention promise
 * (ADR-0026) — and 0 elsewhere, so dev binaries stay disposable.
 * `INVOICE_OBJECT_LOCK_DAYS` overrides both, 0 included.
 */
export function getInvoiceObjectLockDays(): number {
  const env = getEnv();
  return env.INVOICE_OBJECT_LOCK_DAYS ?? (env.NODE_ENV === 'production' ? 3650 : 0);
}

// --- Storage -----------------------------------------------------------------

export const STORAGE_CONFIG = {
  /**
   * Allowed pattern for object storage keys (prevents path traversal).
   * Allowed: alphanumeric, `/`, `_`, `.`, `-`, length 1–1024.
   * Additional structural rules (no `..` sequences, no leading `/` or `.`)
   * are enforced by `validateKey()` in `server/storage/client.ts`.
   * Single source of truth — do not inline this regex elsewhere; import
   * it from here so the key-safety rule cannot drift between call sites.
   */
  validKeyPattern: /^[a-zA-Z0-9/_.-]{1,1024}$/,

  /** Minimum signed URL expiry in seconds. */
  minSignedUrlExpirySec: 1,

  /** Maximum signed URL expiry in seconds. */
  maxSignedUrlExpirySec: 3600,

  /**
   * How long a request to the storage may take until its answer begins, and a
   * transfer may then stand still (AC-965). The SDK makes three attempts, so a
   * call without an answer gives up after 30 to 40 seconds.
   *
   * Much shorter than the backup's limit (`services/backupStorage.ts`): here a
   * user waits, and a call can hold a DB connection. What the app uploads is
   * an invoice PDF, and what it copies is at most a video of
   * `ATTACHMENT_CONFIG.videoCapBytes`.
   */
  requestTimeoutMs: 10_000,

  /** How long an issuance or cancellation waits for those before it (AC-965). */
  invoiceTurnWaitMs: 20_000,

  /**
   * Bucket-orphan prune cadence, in minutes (issue #169). Daily:
   * an orphan is inert — it costs bucket space and nothing else — so
   * nothing is gained by sweeping more often. Source constant, no env
   * override: not a company setting.
   */
  pruneIntervalMinutes: 1440,

  /**
   * Minimum object age, in minutes, before the prune will hide it.
   * Shields the invoice renderer, which PUTs bytes before inserting its
   * row — see
   * `server/storage/pruneBucketOrphans.ts`. 24 h is orders of magnitude
   * beyond that window, and waiting costs nothing. Source constant,
   * no env override: not a company setting.
   */
  pruneMinAgeMinutes: 1440,
} as const;
