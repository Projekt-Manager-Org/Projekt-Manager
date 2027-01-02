/**
 * Environment variable validation.
 * Fails fast at startup if required variables are missing or malformed.
 *
 * Two entry points (issue #139, split per #143 follow-up A-1):
 *   - `validateEnvRuntime()` — boot path; reads `process.env`, re-parses
 *     on every call. Used by start.ts, backup-runner.ts, db/connection.ts,
 *     api-helpers.ts. Runs the schema + the dev-default credential guard.
 *     The other safety guards (`assertAppServerEnv`,
 *     `assertTrustedProxyInProduction`,
 *     `assertStoragePublicEndpointInProduction`,
 *     `assertBackupInProduction`) stay external so each entry point
 *     keeps control of their order and the backup-runner does not get
 *     the app-server-only narrowing.
 *     The cache that previously memoised the first parse was removed
 *     because `getRateLimit()` and other call-time consumers must reflect
 *     env mutations performed during a process's lifetime (notably
 *     vitest tests that mutate `process.env.NODE_ENV` between cases).
 *     Re-parsing is cheap; the perf cost is irrelevant against the
 *     staleness footgun the cache introduced.
 *   - `validateEnvAggregated(input)` — pure function over the supplied
 *     record. Runs the schema AND every cross-field guard in one pass,
 *     aggregating every offence into ONE thrown error so an operator
 *     sees every fault in a single failed deploy, not one-per-reboot.
 *     Used by the deploy pre-flight CLI and by tests.
 */
import { z } from 'zod';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { checkBootstrapCredentialPair } from './bootstrap-credentials.js';
import { BACKUP_REQUIRES, featureStatus, isConfigured } from './features.js';
import { derivePublicKey } from './vapid.js';
import { formatErrorChain } from '../format-error-chain.js';

/**
 * Splits and validates a `TRUSTED_PROXY_CIDRS` value.
 *
 * Accepts a comma-separated list of IPv4/IPv6 addresses or CIDR blocks —
 * the subset of `proxy-addr` syntax that names a concrete peer. proxy-addr's
 * presets (`loopback`, `linklocal`, `uniquelocal`) are deliberately rejected:
 * `uniquelocal` trusts every RFC1918 address, which would let a VPN peer
 * (`10.213.17.0/24`, ADR-0008) forge X-Forwarded-For and shift `request.ip`
 * off itself. Only an explicit address or block that names the reverse proxy
 * is a trust boundary.
 *
 * Returns null when the value is malformed so the schema rejects it at boot,
 * rather than letting proxy-addr throw on the first request.
 */
function parseTrustedProxyCidrs(raw: string): string[] | null {
  const entries = raw.split(',').map((e) => e.trim());
  if (entries.some((e) => e.length === 0)) return null;
  for (const entry of entries) {
    const slash = entry.indexOf('/');
    const addr = slash === -1 ? entry : entry.slice(0, slash);
    const family = net.isIP(addr);
    if (family === 0) return null;
    if (slash !== -1) {
      const prefix = entry.slice(slash + 1);
      if (!/^\d{1,3}$/.test(prefix)) return null;
      if (Number(prefix) > (family === 4 ? 32 : 128)) return null;
    }
  }
  return entries;
}

/**
 * An `age` X25519 public recipient: `age1` + 58 bech32 characters. Shape
 * only — no checksum — but it catches a truncated paste and a private
 * key (`AGE-SECRET-KEY-1…`) before the value reaches a log line.
 */
const AGE_X25519_RECIPIENT_RE = /^age1[02-9ac-hj-np-z]{58}$/;

/**
 * A post-quantum (ML-KEM-768 + X25519 hybrid) `age` recipient: `age1pq1`
 * + 1952 bech32 characters. Same shape-only check as above. The backup
 * recipient (#1228) and the active binary recipient (#1240) must have
 * this shape (AC-797).
 */
const AGE_PQ_RECIPIENT_RE = /^age1pq1[02-9ac-hj-np-z]{1952}$/;

/**
 * `https://<host>/<ping-key>`; a self-hosted service may have more path before
 * the key. The key comes last: it is what the log leaves out.
 */
const ALARM_PING_URL_RE = /^https:\/\/[\w.-]+(:\d+)?(\/[\w-]+)+(?<!\/(server|backup))$/;

/**
 * Splits a `BINARY_AGE_RETIRED_RECIPIENTS` value into its recipients.
 * Returns null on an empty entry (stray comma) or one that is not a
 * public `age1…` recipient of either key type — a key retired before
 * #1240 is X25519 — so the deploy pre-flight rejects it before
 * any container is recreated — the boot probe would otherwise report it
 * only as a key missing from the keyring.
 */
function parseRetiredRecipients(raw: string): string[] | null {
  const entries = raw.split(',').map((e) => e.trim());
  return entries.every((e) => AGE_X25519_RECIPIENT_RE.test(e) || AGE_PQ_RECIPIENT_RE.test(e))
    ? entries
    : null;
}

/**
 * The model that extracts data from emails (ADR-0016) unless
 * `OPENROUTER_MODEL` overrides it. The only place that names it.
 */
export const DEFAULT_LLM_MODEL = 'deepseek/deepseek-v4.1-flash-1214';

export const envSchema = z.object({
  // Listen address. Loopback by default, so a dev server is never on the
  // LAN (#826); docker-compose.yml sets 0.0.0.0 for the container. Not
  // `HOST`: tcsh exports that as the machine name, which beats .env.
  LISTEN_HOST: z.string().trim().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().positive().default(3000),
  // Default to 'production' so an unset NODE_ENV fails safe: the
  // production guards below fire, the session cookie is `Secure` and
  // seeding is skipped. Dev workflows must set NODE_ENV=development
  // explicitly (.env.example). 'test' is accepted
  // because vitest sets it by default; nothing treats it as 'production'.
  // See iteration 5 consolidation review C-2.
  NODE_ENV: z.enum(['development', 'production', 'test']).default('production'),
  // docker-compose.yml puts POSTGRES_PASSWORD into the URL as it is, so a
  // `/`, `#` or `?` in it breaks the URL.
  DATABASE_URL: z
    .string()
    .min(1, { error: 'DATABASE_URL is required', abort: true })
    .refine(
      URL.canParse,
      'DATABASE_URL is not a valid URL. POSTGRES_PASSWORD must not contain / # ?',
    ),
  // STORAGE_* is the app server's object storage (attachments). The backup
  // service (ADR-0020) doesn't touch it — it uses BACKUP_STORAGE_* instead. Optional
  // here so the shared validateEnvRuntime() call in backup-runner.ts doesn't
  // reject for vars the backup path never reads; `assertAppServerEnv()`
  // below (called only from start.ts) enforces presence for the app path.
  STORAGE_ENDPOINT: z.string().optional(),
  // Optional public hostname the browser uses to reach object storage. The app
  // signs presigned PUT / GET URLs against this endpoint (not
  // STORAGE_ENDPOINT, which points at the Docker-internal hostname).
  // Required in production when STORAGE_ENDPOINT is a container-only
  // host — enforced by `assertStoragePublicEndpointInProduction()`.
  // Compose forwards `${STORAGE_PUBLIC_ENDPOINT:-}` so an unset operator
  // value arrives as the empty string, not undefined. Coerce "" →
  // undefined so the truthy / `??` checks downstream (CSP origin
  // extraction in app.ts, the publicEndpoint passthrough in
  // createStorageClient) treat empty as "fall back to STORAGE_ENDPOINT".
  STORAGE_PUBLIC_ENDPOINT: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  STORAGE_BUCKET: z.string().min(1).default('projekt-manager'),
  // Optional per-process key prefix. When set, every storage operation
  // (put / get / head / hide / list / copy / presign) transparently
  // prepends this string; production passes none (callers see and store
  // bare keys). The vitest integration suite sets `test-<pid>/` so each
  // fork's writes land in its own keyspace inside the shared test bucket
  // — mirroring the per-PID DB isolation in `integration-setup.ts`.
  // Must be empty or match `^[a-z0-9][a-z0-9_-]*\/$` (lowercase + digits
  // + `_-`, trailing `/`); collapsing the empty string to undefined keeps
  // the downstream `?? undefined` checks clean.
  STORAGE_KEY_PREFIX: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z
      .string()
      .regex(
        /^[a-z0-9][a-z0-9_-]*\/$/,
        'STORAGE_KEY_PREFIX must match [a-z0-9][a-z0-9_-]*/ (trailing slash required)',
      )
      .optional(),
  ),
  // S3 SigV4 credentials. Optional in the shared schema so the
  // backup-runner path (which never reads them) isn't rejected; mandatory
  // for the app server — presence enforced by `assertAppServerEnv()` /
  // `checkAppServerEnv()`.
  STORAGE_ACCESS_KEY: z.string().optional(),
  STORAGE_SECRET_KEY: z.string().optional(),
  // S3 region used for SigV4 signing. MinIO accepts any value (`us-east-1`
  // is fine in dev); B2's S3-compat surface verifies the bucket-bound
  // region (`us-west-002`, `eu-central-003`, …) and rejects mismatches
  // with `SignatureDoesNotMatch`. Optional in the shared schema so the
  // backup-runner doesn't need it; `assertAppServerEnv()` enforces
  // presence on the app-server path.
  STORAGE_REGION: z.string().optional(),
  DOMAIN: z.string().default('localhost'),
  SEED: z.enum(['true', 'false', 'force']).default('false'),
  // First-run admin bootstrap — see ADR-0010 and issue #57. All three are
  // optional; the "both or neither" pairing and the password policy are
  // enforced by `checkBootstrapCredentialPair` (config/bootstrap-credentials.ts)
  // at two points: the boot path (src/server/bootstrap.ts, DB-empty insert)
  // and the deploy-preflight cross-field guard below.
  // Reverse proxies whose `X-Forwarded-For` the app is willing to believe.
  // Comma-separated IPs / CIDR blocks; must match the pinned
  // `networks.default` subnet in docker-compose.yml, which is the only
  // address Caddy can reach the app from (ADR-0008 topology).
  //
  // Unset ⇒ trust nothing, so `request.ip` is the socket peer — correct for
  // local dev, which bypasses Caddy and hits the app directly.
  // `checkTrustedProxyInProduction()` requires it in production: behind a
  // proxy an unset value silently pins every request to Caddy's container
  // IP, which collapses the login rate limiter into one global bucket and
  // records the proxy instead of the client in the login audit trail.
  //
  // Fastify 5.12.1 removed the numeric hop-count form this used to be set
  // to (`trustProxy: 1`) — see GHSA-3m5p-2c4r-xxw2: a hop count never
  // validated *which* peer connected, so anything reaching the app directly
  // could spoof X-Forwarded-*. An address/CIDR is the documented migration.
  TRUSTED_PROXY_CIDRS: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z
      .string()
      .refine((v) => parseTrustedProxyCidrs(v) !== null, {
        message:
          'TRUSTED_PROXY_CIDRS must be a comma-separated list of IP addresses or CIDR ' +
          'blocks (e.g. "172.16.0.0/16"). proxy-addr presets such as "uniquelocal" are ' +
          'rejected — they trust every private address, not just the reverse proxy.',
      })
      .optional(),
  ),
  BOOTSTRAP_ADMIN_USERNAME: z.string().optional(),
  BOOTSTRAP_ADMIN_PASSWORD: z.string().optional(),
  BOOTSTRAP_ADMIN_DISPLAY_NAME: z.string().optional(),
  // OpenRouter LLM extraction (ADR-0016). Optional — feature is disabled
  // when the key is absent.
  OPENROUTER_API_KEY: z.string().optional(),
  OPENROUTER_MODEL: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.string().default(DEFAULT_LLM_MODEL),
  ),
  // How often the periodic session reaper sweeps expired sessions.
  // Default 60 min is the same cadence the startup-only cleanup used to
  // provide implicitly via server restarts; lower values are fine for
  // environments that want tighter revocation latency.
  SESSION_CLEANUP_INTERVAL_MINUTES: z.coerce.number().int().positive().default(60),
  // Audit-log retention window in days — [C] per architecture.md §12.2
  // and AC-632, AC-633. When unset, the build-time default in
  // `src/config/auditRetention.ts` (90 d) applies. Coerced to integer
  // because a fractional day window makes no sense for a rolling
  // cleanup and the AC-633 log line types `window_days` as integer.
  // preprocess: compose forwards this as `${AUDIT_RETENTION_WINDOW_DAYS:-}`,
  // so an unset var arrives as "" — which `z.coerce.number()` turns into 0
  // and `.positive()` then rejects. Map "" → undefined so .optional() takes
  // over and start.ts falls back to the build-time default.
  AUDIT_RETENTION_WINDOW_DAYS: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.coerce.number().int().positive().optional(),
  ),
  // How often the audit-retention cleanup runs. One run is a single
  // indexed DELETE against the `audit_log_created_at_idx`; daily (1440
  // min) is the production default because retention is a cleanup, not
  // a latency-sensitive sweep. Overridable per deployment — tests leave
  // the scheduler untouched and call the service directly.
  AUDIT_RETENTION_INTERVAL_MINUTES: z.coerce.number().int().positive().default(1440),
  // Login-rate-limit ceiling — moved into the schema in #139 to close the
  // last raw-`process.env` read inside the configuration boundary.
  // The build-time default in `getRateLimit()` is environment-aware
  // (5/min in production, 30/min elsewhere); this override applies
  // when the operator sets a numeric value. Same `${VAR:-}` empty-string
  // preprocess as AUDIT_RETENTION_WINDOW_DAYS.
  LOGIN_RATE_LIMIT_MAX: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.coerce.number().int().positive().optional(),
  ),
  // ---------------------------------------------------------------
  // Layer 2 backup (ADR-0020). Consumed by the `backup-runner` CLI;
  // the app server only checks their presence. Declared here so the
  // schema remains the single source of truth. Optional in the schema so dev
  // and test run without backup; production requires them
  // (`checkBackupInProduction`, AC-774).
  // ---------------------------------------------------------------
  BACKUP_STORAGE_ACCESS_KEY: z.string().optional(),
  BACKUP_STORAGE_SECRET_KEY: z.string().optional(),
  BACKUP_STORAGE_ENDPOINT: z.string().optional(),
  BACKUP_STORAGE_BUCKET: z.string().optional(),
  BACKUP_STORAGE_REGION: z.string().optional(),
  /** Public age recipient (asymmetric). Encryption fails fast if empty
   * to preserve the "no plaintext at rest" invariant (AC-167).
   *
   * Post-quantum only (#1228): backups must stay confidential for
   * years, and a legacy X25519 key is open to harvest-now-decrypt-later.
   * The shape check also rejects a private identity pasted by mistake at
   * boot, instead of it producing undecryptable backups.
   *
   * `preprocess('' → undefined)` mirrors the pattern used by
   * STORAGE_PUBLIC_ENDPOINT and other compose-forwarded keys:
   * docker-compose.yml writes `${BACKUP_AGE_RECIPIENT:-}`, which materialises
   * as the empty string when the operator has not sourced
   * secrets.env.age (dev workflows; backup profile gated off). Without
   * the preprocess, the empty string would fail the refine instead of
   * reading as unset — outside production a valid state; in production
   * `checkBackupInProduction` names it (AC-774). */
  BACKUP_AGE_RECIPIENT: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z
      .string()
      .optional()
      .refine(
        (v) => v === undefined || AGE_PQ_RECIPIENT_RE.test(v),
        'BACKUP_AGE_RECIPIENT must be a post-quantum public age recipient (age1pq1…, 1959 characters), ' +
          'not a legacy X25519 key or the private identity. Re-derive with: age-keygen -y <identity-file>',
      ),
  ),
  /** Tmpfs-resident identity path used by the drill decrypt step.
   * Default matches the tmpfs mount in docker-compose.yml's `backup`
   * service so operators don't need to set it. */
  BACKUP_AGE_IDENTITY_PATH: z.string().default('/run/backup-key/identity'),
  /** The alarm service outside the server (docs/ops/outside-alarm.md): its
   * address including the project's ping key, so a secret. The name of a
   * signal is appended. Optional: unset, no signal is sent. */
  ALARM_PING_URL: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z
      .string()
      .regex(
        ALARM_PING_URL_RE,
        'ALARM_PING_URL must look like https://hc-ping.com/<ping-key>, ' +
          'without the name of a check and without a slash at the end.',
      )
      .optional(),
  ),
  // ---------------------------------------------------------------
  // Binary attachment encryption (ADR-0024 / AC-438). Independent keypair from
  // BACKUP_AGE_RECIPIENT above — separate rotation cadence and
  // separate blast radius. The boot-time probe
  // `assertBinaryIdentityLoaded` refuses to start the app service when
  // the recipients derived from the tmpfs-loaded keyring are not exactly
  // BINARY_AGE_RECIPIENT plus BINARY_AGE_RETIRED_RECIPIENTS.
  // ---------------------------------------------------------------
  /** Post-quantum public age recipient for wrapping per-attachment DEKs (AC-797).
   * Optional at the schema layer because the backup-runner CLI shares
   * `validateEnvRuntime`; `assertAppServerEnv` enforces presence on the
   * app-server boot path. */
  BINARY_AGE_RECIPIENT: z
    .string()
    .refine(
      (v) => v === '' || AGE_PQ_RECIPIENT_RE.test(v),
      'BINARY_AGE_RECIPIENT must be a post-quantum public age recipient (age1pq1…, 1959 characters), ' +
        'not a legacy X25519 key or the private identity. Re-derive with: age-keygen -y <identity-file>',
    )
    .optional(),
  /** Public recipients of retired binary keypairs (ADR-0024 § Key
   * rotation): unwrap only, never wrapped to. Compose forwards
   * `${VAR:-}`, so "" means none. */
  BINARY_AGE_RETIRED_RECIPIENTS: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z
      .string()
      .transform((v, ctx) => {
        const parsed = parseRetiredRecipients(v);
        if (parsed === null) {
          ctx.addIssue({
            code: 'custom',
            message:
              'BINARY_AGE_RETIRED_RECIPIENTS must be a comma-separated list of public ' +
              'recipients (age1… or age1pq1…), with no empty entries.',
          });
          return z.NEVER;
        }
        return parsed;
      })
      .default([]),
  ),
  /** Tmpfs-resident path the boot probe reads the operator-loaded
   * private identity from. Default matches the tmpfs mount declared on
   * the `app` service in docker-compose.yml — operators that follow the
   * runbook do not need to set this explicitly. */
  BINARY_AGE_IDENTITY_PATH: z.string().default('/run/binary-key/identity'),
  // ---------------------------------------------------------------
  // Web Push / VAPID (ADR-0023). The public key is derived
  // from the private half at startup (P-256 ECDSA — `src/server/config/vapid.ts`),
  // so the operator only maintains the private key. In production,
  // missing `VAPID_PRIVATE_KEY` falls back to `noopPushDispatcher` with
  // a startup warn. In development `withDevVapidDefaults` generates a key
  // into `data/.vapid/private-key` on first boot so push works zero-config.
  // `VAPID_SUBJECT` must be either a `mailto:` URL or an `https:` URL
  // per RFC 8292 §2.1 — checked by the deploy pre-flight.
  // ---------------------------------------------------------------
  VAPID_PRIVATE_KEY: z.string().optional(),
  VAPID_SUBJECT: z.string().optional(),
  // ---------------------------------------------------------------
  // Attachment reapers (architecture.md §12.2). Each override follows
  // the "empty string → undefined" pattern so docker-compose's `${VAR:-}`
  // forward does not collapse an unset variable into 0 (which
  // `.positive()` would then reject). Defaults live in
  // `src/config/attachmentConfig.ts`; the caps and the self-delete grace
  // are source constants (ARCHITECTURE.md § Configuration boundary).
  // ---------------------------------------------------------------
  // At least 2: `sign` stops a minute before the TTL (AC-798), so a
  // 1-minute TTL would refuse every upload.
  ATTACHMENT_ORPHAN_REAPER_TTL_MINUTES: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.coerce.number().int().min(2, 'must be at least 2 minutes').optional(),
  ),
  ATTACHMENT_ORPHAN_REAPER_INTERVAL_MINUTES: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.coerce.number().int().positive().optional(),
  ),
  ATTACHMENT_HIDDEN_REAPER_INTERVAL_MINUTES: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.coerce.number().int().positive().optional(),
  ),
  // ---------------------------------------------------------------
  // Storage capacity declaration (architecture.md §12.2). The stored
  // ciphertext volume the deployment's bucket is provisioned for; the
  // threshold monitor warns the owner at
  // `THRESHOLD_MONITOR.storageWarnPercent` of this figure.
  //
  // Env rather than a source constant because it tracks the bucket this
  // deployment points at, not policy — a second deployment against a
  // bigger bucket must not need a code edit to tell the truth about its
  // own capacity.
  //
  // Optional, no default: an unset value means "capacity undeclared" and
  // the monitor skips the storage check entirely (logged once at
  // startup). A default here would be a fabricated capacity figure, and
  // warnings measured against a number nobody chose are worse than no
  // warnings. Power-of-1024 GB, matching `formatBytes`.
  // ---------------------------------------------------------------
  STORAGE_QUOTA_GB: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.coerce.number().int().positive().optional(),
  ),
  // ---------------------------------------------------------------
  // Full-account takeout staging (ADR-0018 / ADR-0024, data-model.md
  // §5.18, architecture.md §12.2). The export job builds the
  // archive (envelope + every ready attachment's plaintext) and stages
  // it on a VPS-local path — never on B2 (ADR-0024: plaintext stays
  // inside the trust radius). `TAKEOUT_STAGING_TTL_MINUTES` is the [C]
  // age after which the scheduled reaper sweeps a `ready` artifact
  // (default 1440 = §12.2's 24h, mirroring the ATTACHMENT_*_REAPER TTLs).
  // `TAKEOUT_STAGING_DIR` is the staging directory; the default lands
  // under the OS temp dir so the test env and a zero-config dev boot
  // both work without an explicit value. The builder creates the dir
  // before the first write.
  // ---------------------------------------------------------------
  TAKEOUT_STAGING_TTL_MINUTES: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.coerce.number().int().positive().default(1440),
  ),
  TAKEOUT_STAGING_DIR: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.string().default(path.join(os.tmpdir(), 'projekt-manager-takeout')),
  ),
  // The commit the image was built from, for the export's manifest
  // (data-model.md §5.8). Baked into the image (Dockerfile), never configured.
  GIT_SHA: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  // ---------------------------------------------------------------
  // Invoice retention (ADR-0026, architecture.md §12.2, AC-710).
  // Per-object Compliance lock (days from write) on every rendered
  // invoice PDF/A-3; 0 writes no lock. Unset, the environment-aware
  // default in `getInvoiceObjectLockDays()` applies.
  // Integer ≥ 0 — bounds match architecture.md §12.2.
  // Independent of the bucket-default retention R (attachments).
  // ---------------------------------------------------------------
  // `.max(36525)` is a 100-year sanity cap: a Compliance lock cannot be
  // shortened once written, so an absurd value must fail at boot.
  INVOICE_OBJECT_LOCK_DAYS: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.coerce.number().int().min(0).max(36525).optional(),
  ),
  // ---------------------------------------------------------------
  // Realtime invalidation channel (ADR-0025).
  // Heartbeat cadence on the held SSE response — a `heartbeat`
  // event every `n` ms. The default (25 s) is in the [C] catalogue
  // (architecture.md §12.2) and aligns with reverse-proxy / browser
  // idle-disconnect windows; the override
  // exists so integration tests can drive the heartbeat at sub-second
  // cadence rather than waiting >25 s of wall-clock per case.
  // ---------------------------------------------------------------
  SSE_HEARTBEAT_INTERVAL_MS: z.preprocess(
    (v) => (v === '' ? undefined : v),
    // Bounds match the spec in architecture.md §12.2:
    //   1 s — below this the heartbeat floods the socket and stops
    //         being a keepalive
    //   25 s — above this the page takes a quiet connection for a dead
    //         one (`SILENCE_LIMIT_MS` in src/sse/client.ts)
    z.coerce.number().int().min(1000).max(25_000).default(25_000),
  ),
});

export type Env = z.infer<typeof envSchema>;

/** Development passwords for the database: `.env.example`, CI, older setups. */
const DEV_DATABASE_PASSWORDS: readonly string[] = ['changeme', 'postgres', 'devpassword'];

/**
 * Adds an issue when a production database still has a development password.
 * Read from `DATABASE_URL`, the only place docker-compose.yml passes it to
 * the app and the backup service. The storage emulator's root credentials
 * reach neither. The issue does not repeat the password.
 */
export function assertNoDevCredentials(
  source: Record<string, string | undefined>,
  issues: string[],
): void {
  if (source.NODE_ENV !== 'production') return;
  const password = URL.parse(source.DATABASE_URL ?? '')?.password;
  if (password !== undefined && DEV_DATABASE_PASSWORDS.includes(password)) {
    issues.push(
      'DATABASE_URL has a well-known development password. ' +
        'Set POSTGRES_PASSWORD to a secure value for production.',
    );
  }
}

/**
 * Boot path. Parses `process.env`, returns the typed `Env`. Runs the
 * schema + `assertNoDevCredentials` so a forgotten dev-default credential
 * trips at boot regardless of which binary started — start.ts and
 * backup-runner.ts share this one check. The other cross-field guards
 * (`assertAppServerEnv`, `assertTrustedProxyInProduction`,
 * `assertStoragePublicEndpointInProduction`, `assertBackupInProduction`)
 * stay external so the caller
 * keeps control of their order and so the app-server-only narrowing
 * (`assertAppServerEnv`) doesn't reject the backup-runner path.
 */
export function validateEnvRuntime(): Env {
  return parseAndAggregate(process.env, { runAllGuards: false });
}

const backupStorageSchema = envSchema.pick({
  BACKUP_STORAGE_ENDPOINT: true,
  BACKUP_STORAGE_BUCKET: true,
  BACKUP_STORAGE_ACCESS_KEY: true,
  BACKUP_STORAGE_SECRET_KEY: true,
  BACKUP_STORAGE_REGION: true,
});
export type BackupStorageEnv = z.infer<typeof backupStorageSchema>;

/**
 * Only the backup storage values, through the same schema. For the backup-runner
 * operator subcommands (#1241), which run without the app's
 * configuration: no database, no recipient.
 */
export function backupStorageEnvRuntime(): BackupStorageEnv {
  return backupStorageSchema.parse(process.env);
}

/**
 * Pre-flight / test path. Pure function over the supplied record. Runs
 * the schema AND every cross-field guard in one pass; all offences are
 * aggregated into a single thrown Error so a misconfigured deploy
 * iterates once, not N times (issue #139, AC-231).
 */
export function validateEnvAggregated(input: Record<string, string | undefined>): Env {
  return parseAndAggregate(input, { runAllGuards: true });
}

/**
 * Access the validated env. Re-parses `process.env` on every call (see
 * file header for rationale). Throws if validation fails — same surface
 * as `validateEnvRuntime()`.
 */
export function getEnv(): Env {
  return validateEnvRuntime();
}

/**
 * Run the schema and (optionally) every cross-field guard, accumulating
 * issues into a single thrown error. The `runAllGuards` switch controls
 * whether the cross-field guards (assertAppServerEnv and friends) run
 * in this pass: `validateEnvAggregated` passes `true` to surface every
 * offence at once; `validateEnvRuntime` passes `false` because start.ts
 * calls those guards itself with the typed `Env` afterwards (this
 * avoids double-running them and preserves the historical wiring).
 *
 * `assertNoDevCredentials` runs in BOTH paths because the app and the
 * backup service both connect to the database.
 *
 * Cross-field guards in the aggregated path operate on `source`
 * directly (not the parsed Env) so a schema failure on one field does
 * not silence the guard for an unrelated field. AC-231 wants every
 * offence reported in one pass — so a `PORT=0` Zod failure must NOT
 * mask an unset `TRUSTED_PROXY_CIDRS` in production.
 */
function parseAndAggregate(
  source: Record<string, string | undefined>,
  opts: { runAllGuards: boolean },
): Env {
  const issues: string[] = [];
  const result = envSchema.safeParse(source);
  if (!result.success) {
    for (const i of result.error.issues) {
      const pathStr = i.path.length > 0 ? i.path.join('.') : '<root>';
      issues.push(`${pathStr}: ${i.message}`);
    }
  }

  if (opts.runAllGuards) {
    for (const check of CROSS_FIELD_GUARDS) {
      const r = check(source);
      if (!r.ok) issues.push(r.message);
    }
  }

  // Dev-credential check uses the raw source map, so it can fire
  // regardless of whether the schema parse succeeded.
  assertNoDevCredentials(source, issues);

  if (issues.length > 0) {
    throw new Error(`Environment validation failed:\n${issues.map((m) => `  - ${m}`).join('\n')}`);
  }
  // Issues empty ⇒ schema succeeded — every Zod failure was pushed into
  // `issues` above, so reaching this point with `result.success === false`
  // is impossible.
  if (!result.success) throw new Error('unreachable: schema fail did not push issues');
  return result.data;
}

// ---------------------------------------------------------------------
// Cross-field guards.
//
// Each guard is one shared predicate (`check*`) returning a structured
// result. Two consumers route through it:
//   - The exported typed-Env throw helpers (`assert*`) — called by
//     start.ts at boot, used by tests, throws on failure.
//   - The aggregated validator's `parseAndAggregate` — collects the
//     same predicate's failure into the aggregated error message.
//
// Single source per predicate eliminates the silent drift mode flagged
// in #143 follow-up A-3: a regression that softens a predicate used to
// need updating in two places; the path that wasn't updated kept the old
// behaviour. Now there is exactly one body to soften.
//
// Three guards are aggregated-path-ONLY and have no `assert*` counterpart:
// `checkBootstrapCredentials`, `checkVapidKeyShape` (#245) and
// `checkVapidSubject`. That asymmetry is intentional — see each function's
// doc comment — and must not be "fixed" by adding a boot-path wrapper.
// ---------------------------------------------------------------------

type GuardResult = { ok: true } | { ok: false; message: string };

/**
 * Structural source shape readable by the cross-field guards. Both the
 * raw `Record<string, string | undefined>` (preflight path) and the
 * typed `Env` (boot path) are assignable here — the guards read these
 * fields by name, never the index signature.
 */
type GuardSource = {
  NODE_ENV?: string | undefined;
  TRUSTED_PROXY_CIDRS?: string | undefined;
  STORAGE_ENDPOINT?: string | undefined;
  STORAGE_PUBLIC_ENDPOINT?: string | undefined;
  STORAGE_ACCESS_KEY?: string | undefined;
  STORAGE_SECRET_KEY?: string | undefined;
  STORAGE_REGION?: string | undefined;
  BINARY_AGE_RECIPIENT?: string | undefined;
  BOOTSTRAP_ADMIN_USERNAME?: string | undefined;
  BOOTSTRAP_ADMIN_PASSWORD?: string | undefined;
  VAPID_PRIVATE_KEY?: string | undefined;
  VAPID_SUBJECT?: string | undefined;
  BACKUP_STORAGE_ACCESS_KEY?: string | undefined;
  BACKUP_STORAGE_SECRET_KEY?: string | undefined;
  BACKUP_STORAGE_ENDPOINT?: string | undefined;
  BACKUP_STORAGE_BUCKET?: string | undefined;
  BACKUP_STORAGE_REGION?: string | undefined;
  BACKUP_AGE_RECIPIENT?: string | undefined;
};

const TRUSTED_PROXY_MISSING_MSG =
  'Refusing to start: TRUSTED_PROXY_CIDRS is unset in production. ' +
  'The app serves behind Caddy (ADR-0008), so without it every request is ' +
  'attributed to the proxy container IP — the login rate limiter degrades to ' +
  'one global bucket and the audit trail records the proxy, not the client. ' +
  'Set it to the pinned networks.default subnet in docker-compose.yml.';

function appServerMissingMsg(missing: ReadonlyArray<string>): string {
  return (
    `App server requires these env vars: ${missing.join(', ')}. ` +
    'They are optional in the shared schema so the backup-runner CLI ' +
    'can share validateEnvRuntime(), but the app server cannot start without them.'
  );
}

function storagePublicEndpointMsg(endpoint: string): string {
  return (
    `Refusing to start: STORAGE_ENDPOINT (${endpoint}) is a container-only ` +
    'hostname but STORAGE_PUBLIC_ENDPOINT is not set. Presigned URLs the browser ' +
    'receives would be unreachable. Set STORAGE_PUBLIC_ENDPOINT to the public ' +
    'URL the browser can reach for presigned uploads/downloads. ' +
    'For B2 prod, leave STORAGE_PUBLIC_ENDPOINT unset and use the public ' +
    'B2 endpoint as STORAGE_ENDPOINT directly. See ' +
    'docs/ops/object-storage-provisioning.md.'
  );
}

/**
 * App-server presence predicate: every STORAGE_* must be set. The
 * shared schema keeps these optional so the backup-runner CLI (which
 * doesn't use STORAGE_*) can share `validateEnvRuntime()`; this guard
 * restores the fail-fast semantic for the app server. Reports every
 * missing var in one message so an operator sees the full set, not
 * one-per-restart. STORAGE_BUCKET is not here: the schema refuses it empty.
 */
function checkAppServerEnv(source: GuardSource): GuardResult {
  const missing: string[] = [];
  if (!source.STORAGE_ENDPOINT) missing.push('STORAGE_ENDPOINT');
  if (!source.STORAGE_ACCESS_KEY) missing.push('STORAGE_ACCESS_KEY');
  if (!source.STORAGE_SECRET_KEY) missing.push('STORAGE_SECRET_KEY');
  if (!source.STORAGE_REGION) missing.push('STORAGE_REGION');
  if (!source.BINARY_AGE_RECIPIENT) missing.push('BINARY_AGE_RECIPIENT');
  return missing.length === 0 ? { ok: true } : { ok: false, message: appServerMissingMsg(missing) };
}

/**
 * Reverse-proxy trust predicate: refuses to start in production when the
 * X-Forwarded-For trust boundary is unconfigured.
 *
 * Production always runs behind Caddy (ADR-0008), so `request.ip` is only
 * the real client if the app trusts the proxy's address. With
 * `TRUSTED_PROXY_CIDRS` unset, Fastify falls back to the socket peer and
 * every request is attributed to Caddy's container IP — the login rate
 * limiter ([C] LOGIN_RATE_LIMIT_MAX) degrades to a single global bucket,
 * so one client can lock out every user, and the login audit trail records
 * the proxy rather than the client.
 *
 * That failure is silent — the app serves normally — which is exactly the
 * case this project refuses to ship: fail the deploy instead.
 *
 * Dev and test do not trip this guard: they bypass Caddy, so the socket
 * peer already IS the client and trusting nothing is the correct posture.
 */
function checkTrustedProxyInProduction(source: GuardSource): GuardResult {
  if (source.NODE_ENV !== 'production') return { ok: true };
  if (source.TRUSTED_PROXY_CIDRS) return { ok: true };
  return { ok: false, message: TRUSTED_PROXY_MISSING_MSG };
}

/**
 * Backup presence predicate (AC-774): refuses to start in production
 * unless every value the backup needs is set. The kickoff requires
 * backups; without this, a production deploy starts with backup
 * disabled and the badge turns red only days later. Reports every
 * missing value at once (AC-231). The list is the backup feature's
 * catalog entry, so the guard and the feature manifest cannot drift.
 */
function checkBackupInProduction(source: GuardSource): GuardResult {
  if (source.NODE_ENV !== 'production') return { ok: true };
  const missing = BACKUP_REQUIRES.filter((name) => !isConfigured(source[name]));
  if (missing.length === 0) return { ok: true };
  return {
    ok: false,
    message: `Refusing to start: backup is required in production, but ${missing.join(', ')} ${
      missing.length === 1 ? 'is' : 'are'
    } not set. See docs/ops/backup/setup.md.`,
  };
}

/**
 * Container-hostname predicate: refuses to start in production when the
 * storage client would sign presigned URLs against a container-only
 * hostname. Without `STORAGE_PUBLIC_ENDPOINT`, the app signs URLs using
 * `STORAGE_ENDPOINT` (e.g. `http://storage:9000`) and hands them to the
 * browser — which cannot resolve the Docker-internal host, so every
 * upload POST fails silently and the `pending → ready` transition
 * never happens. That defect sat on the VPS undetected until an
 * operator noticed attachments never saving.
 *
 * Dev (STORAGE_ENDPOINT = localhost or an IP) does not trip this guard
 * because dev exposes the storage emulator on the host; the browser reaches the same
 * endpoint the app reaches.
 */
function checkStoragePublicEndpointInProduction(source: GuardSource): GuardResult {
  if (source.NODE_ENV !== 'production') return { ok: true };
  const endpoint = source.STORAGE_ENDPOINT;
  if (!endpoint) return { ok: true }; // covered by checkAppServerEnv
  if (source.STORAGE_PUBLIC_ENDPOINT) return { ok: true };
  if (!hostnameLooksInternal(endpoint)) return { ok: true };
  return { ok: false, message: storagePublicEndpointMsg(endpoint) };
}

/**
 * Bootstrap-credential predicate (#245). Validates the `BOOTSTRAP_ADMIN_*`
 * pairing and password policy *when present*, reusing the same
 * `checkBootstrapCredentialPair` the boot path uses so the two enforcement
 * points cannot diverge.
 *
 * Deploy-preflight-ONLY by construction: it lives in `CROSS_FIELD_GUARDS`,
 * which only `validateEnvAggregated` runs. There is deliberately no
 * `assert*` boot-path wrapper — ADR-0010 requires bootstrap to be a DB-gated
 * no-op on a populated users table, so leftover/invalid `BOOTSTRAP_ADMIN_*`
 * vars must NOT crash a restart. The strict enforcement belongs at the
 * non-destructive deploy gate, where there is no DB to gate on. Do not add
 * an `assert*` counterpart: it would pull this onto the boot path and
 * reintroduce the destructive crash-on-recreate this guard exists to
 * replace.
 */
function checkBootstrapCredentials(source: GuardSource): GuardResult {
  const message = checkBootstrapCredentialPair({
    username: source.BOOTSTRAP_ADMIN_USERNAME,
    password: source.BOOTSTRAP_ADMIN_PASSWORD,
  });
  return message === null ? { ok: true } : { ok: false, message };
}

/**
 * VAPID key-shape predicate (#245). When `VAPID_PRIVATE_KEY` is present,
 * derives the public half to assert it is a well-formed 32-byte P-256
 * scalar — the same `derivePublicKey` check the runtime resolver applies,
 * surfaced at deploy time so a malformed key fails the preflight instead of
 * crash-looping the recreated container.
 *
 * Empty / whitespace-only is "not configured" (compose forwards
 * `${VAPID_PRIVATE_KEY:-}`, so an unconfigured deploy sends ""); push then
 * runs in no-op mode. Aggregated-path-only for the same reason as
 * `checkBootstrapCredentials`: the boot path resolves VAPID material via
 * `resolveVapidKeyMaterial`, which owns its own malformed-key throw.
 */
function checkVapidKeyShape(source: GuardSource): GuardResult {
  const key = source.VAPID_PRIVATE_KEY?.trim();
  if (!key) return { ok: true };
  try {
    derivePublicKey(key);
  } catch (err) {
    const reason = formatErrorChain(err);
    return {
      ok: false,
      message: `VAPID_PRIVATE_KEY is malformed (expected urlsafe-base64 32-byte P-256 scalar): ${reason}`,
    };
  }
  return { ok: true };
}

/**
 * VAPID subject predicate, by the rule web-push applies to every push: an
 * `https:` or `mailto:` URL. Any other subject would leave push enabled in
 * the manifest and fail each push. Boot does not check it: a wrong subject
 * costs the pushes, a refused restart the whole app.
 */
function checkVapidSubject(source: GuardSource): GuardResult {
  if (!featureStatus(source, 'push').enabled) return { ok: true };
  const protocol = URL.parse((source.VAPID_SUBJECT ?? '').trim())?.protocol;
  if (protocol === 'mailto:' || protocol === 'https:') return { ok: true };
  return {
    ok: false,
    message: 'VAPID_SUBJECT must be a mailto: or https: URL, e.g. mailto:admin@example.com.',
  };
}

/** Iteration order for `parseAndAggregate`. Stable so the aggregated
 * error message lists offences in a deterministic order. */
const CROSS_FIELD_GUARDS: ReadonlyArray<(source: GuardSource) => GuardResult> = [
  checkAppServerEnv,
  checkTrustedProxyInProduction,
  checkStoragePublicEndpointInProduction,
  checkBackupInProduction,
  checkBootstrapCredentials,
  checkVapidKeyShape,
  checkVapidSubject,
];

/**
 * Hostname-looks-internal heuristic: no dot and not an IP literal. The
 * Docker-internal hostnames used by compose (`storage`, `db`, `app`) all
 * hit this, whereas a public URL (`storage.example.com`) does not. Used
 * only by `checkStoragePublicEndpointInProduction()` — a literal IP
 * (`http://10.0.0.5:9000`) is legitimate in self-hosted setups and is
 * NOT treated as internal.
 */
function hostnameLooksInternal(endpoint: string): boolean {
  let host: string;
  try {
    host = new URL(endpoint).hostname;
  } catch {
    // Malformed endpoint — let the storage client surface the real error
    // at connect time rather than double-reporting it here.
    return false;
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return false;
  return !host.includes('.');
}

// ---------------------------------------------------------------------
// Typed-Env throw helpers — the public API for start.ts. Each delegates
// to the corresponding shared predicate above, throwing on failure.
// ---------------------------------------------------------------------

/**
 * `Env` with the STORAGE_* fields narrowed to non-nullable strings —
 * the shape the app server sees after `assertAppServerEnv()` succeeds.
 */
export type AppServerEnv = Env & {
  STORAGE_ENDPOINT: string;
  STORAGE_ACCESS_KEY: string;
  STORAGE_SECRET_KEY: string;
  STORAGE_REGION: string;
};

/**
 * App-server-only presence check for the S3-backed attachment storage
 * config. Narrows the Env type so downstream calls in start.ts don't need
 * `!` non-null assertions on the STORAGE_* fields.
 */
export function assertAppServerEnv(env: Env): asserts env is AppServerEnv {
  const r = checkAppServerEnv(env);
  if (!r.ok) throw new Error(r.message);
}

/**
 * Refuses to start in production when the reverse-proxy trust boundary
 * (`TRUSTED_PROXY_CIDRS`) is unconfigured.
 */
export function assertTrustedProxyInProduction(env: Env): void {
  const r = checkTrustedProxyInProduction(env);
  if (!r.ok) throw new Error(r.message);
}

/**
 * Refuses to start in production when the storage client would sign
 * presigned URLs against a container-only hostname.
 */
export function assertStoragePublicEndpointInProduction(env: Env): void {
  const r = checkStoragePublicEndpointInProduction(env);
  if (!r.ok) throw new Error(r.message);
}

/**
 * Refuses to start in production unless every value the backup needs
 * is set (AC-774).
 */
export function assertBackupInProduction(env: Env): void {
  const r = checkBackupInProduction(env);
  if (!r.ok) throw new Error(r.message);
}
