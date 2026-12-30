/**
 * Environment safety tests — pure-function tests for the production
 * startup guards, plus call-site pins on start.ts so a guard cannot be
 * silently detached from the actual startup path. Runs under the
 * integration project (by directory), but does NOT spin up the app or
 * touch the database.
 */

import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, it, expect } from 'vitest';
import webpush from 'web-push';
import {
  assertAppServerEnv,
  assertBackupInProduction,
  assertStoragePublicEndpointInProduction,
  assertTrustedProxyInProduction,
  DEFAULT_LLM_MODEL,
  envSchema,
  validateEnvAggregated,
  validateEnvRuntime,
} from '../config/env.js';
import type { Env } from '../config/env.js';
import { ageKeyPair } from '../../test/ageKeys.js';

/** A well-formed post-quantum recipient for fixtures that don't exercise the binary key. */
const PLACEHOLDER_BINARY_RECIPIENT = ageKeyPair('pq').recipient;

/** A post-quantum backup recipient, as `age-keygen` produces it (#1228). */
const BACKUP_RECIPIENT = ageKeyPair('pq').recipient;

/** Every value the backup needs — required in production (AC-774). */
const PROD_BACKUP_VALUES = {
  BACKUP_STORAGE_ACCESS_KEY: 'backup-ak',
  BACKUP_STORAGE_SECRET_KEY: 'backup-sk',
  BACKUP_STORAGE_ENDPOINT: 'https://s3.example.com',
  BACKUP_STORAGE_BUCKET: 'pm-backups',
  BACKUP_STORAGE_REGION: 'eu-central-003',
  BACKUP_AGE_RECIPIENT: BACKUP_RECIPIENT,
} as const;

/** Minimal Env shape with only the fields the startup guards read. */
function makeEnv(overrides: Partial<Env>): Env {
  return {
    LISTEN_HOST: '127.0.0.1',
    PORT: 3000,
    NODE_ENV: 'production',
    DATABASE_URL: 'postgres://unused',
    STORAGE_ENDPOINT: 'http://unused',
    STORAGE_PUBLIC_ENDPOINT: undefined,
    STORAGE_BUCKET: 'unused',
    STORAGE_ACCESS_KEY: 'unused',
    STORAGE_SECRET_KEY: 'unused',
    STORAGE_REGION: 'us-east-1',
    DOMAIN: 'localhost',
    SEED: 'false',
    // Left unset so a default makeEnv() (NODE_ENV=production) trips
    // checkTrustedProxyInProduction — the arm that guard's test needs.
    TRUSTED_PROXY_CIDRS: undefined,
    BOOTSTRAP_ADMIN_USERNAME: undefined,
    BOOTSTRAP_ADMIN_PASSWORD: undefined,
    BOOTSTRAP_ADMIN_DISPLAY_NAME: undefined,
    OPENROUTER_API_KEY: undefined,
    OPENROUTER_MODEL: DEFAULT_LLM_MODEL,
    SESSION_CLEANUP_INTERVAL_MINUTES: 60,
    AUDIT_RETENTION_WINDOW_DAYS: undefined,
    AUDIT_RETENTION_INTERVAL_MINUTES: 1440,
    // Layer 2 backup env — unset, so production fixtures trip the backup
    // guard (AC-774) only where a test checks it. Only the fields the
    // production-safety guards read are declared here; other optionals
    // (LOGIN_RATE_LIMIT_MAX, ATTACHMENT_*) are intentionally omitted to
    // keep the fixture focused on the guards under test.
    BACKUP_STORAGE_ACCESS_KEY: undefined,
    BACKUP_STORAGE_SECRET_KEY: undefined,
    BACKUP_STORAGE_ENDPOINT: undefined,
    BACKUP_STORAGE_BUCKET: undefined,
    BACKUP_STORAGE_REGION: undefined,
    BACKUP_AGE_RECIPIENT: undefined,
    BACKUP_AGE_IDENTITY_PATH: '/run/backup-key/identity',
    // BINARY_AGE_RECIPIENT placeholder so happy-path fixtures pass the
    // app-server presence check (ADR-0024). Per-test arms override to
    // undefined when exercising the missing-field branch.
    BINARY_AGE_RECIPIENT: PLACEHOLDER_BINARY_RECIPIENT,
    BINARY_AGE_RETIRED_RECIPIENTS: [],
    BINARY_AGE_IDENTITY_PATH: '/run/binary-key/identity',
    VAPID_PRIVATE_KEY: undefined,
    VAPID_SUBJECT: undefined,
    SSE_HEARTBEAT_INTERVAL_MS: 25_000,
    INVOICE_OBJECT_LOCK_DAYS: 0,
    TAKEOUT_STAGING_TTL_MINUTES: 1440,
    TAKEOUT_STAGING_DIR: '/tmp/projekt-manager-takeout',
    ...overrides,
  };
}

/**
 * `assertAppServerEnv` — the app-server-only presence check for the S3
 * storage surface. The shared schema keeps STORAGE_* optional so the
 * backup-runner CLI can share validateEnvRuntime(); this guard restores the
 * fail-fast semantic where it matters (start.ts) without forcing the
 * backup path to carry values it never reads.
 */
describe('assertAppServerEnv', () => {
  it('throws when STORAGE_ENDPOINT is missing', () => {
    expect(() => assertAppServerEnv(makeEnv({ STORAGE_ENDPOINT: undefined }))).toThrow(
      /STORAGE_ENDPOINT/,
    );
  });

  it('throws when STORAGE_ACCESS_KEY is missing', () => {
    expect(() => assertAppServerEnv(makeEnv({ STORAGE_ACCESS_KEY: undefined }))).toThrow(
      /STORAGE_ACCESS_KEY/,
    );
  });

  it('throws when STORAGE_SECRET_KEY is missing', () => {
    expect(() => assertAppServerEnv(makeEnv({ STORAGE_SECRET_KEY: undefined }))).toThrow(
      /STORAGE_SECRET_KEY/,
    );
  });

  it('throws when STORAGE_REGION is missing', () => {
    expect(() => assertAppServerEnv(makeEnv({ STORAGE_REGION: undefined }))).toThrow(
      /STORAGE_REGION/,
    );
  });

  it('throws when BINARY_AGE_RECIPIENT is missing (ADR-0024 boot probe upstream)', () => {
    // Presence check happens before the boot probe so an unset env var
    // surfaces as "BINARY_AGE_RECIPIENT not configured" rather than the
    // probe's "wrong identity loaded" diagnostic — see start.ts wiring.
    expect(() => assertAppServerEnv(makeEnv({ BINARY_AGE_RECIPIENT: undefined }))).toThrow(
      /BINARY_AGE_RECIPIENT/,
    );
  });

  it('lists every missing field in a single error', () => {
    expect(() =>
      assertAppServerEnv(
        makeEnv({
          STORAGE_ENDPOINT: undefined,
          STORAGE_ACCESS_KEY: undefined,
          STORAGE_SECRET_KEY: undefined,
          STORAGE_REGION: undefined,
        }),
      ),
    ).toThrow(/STORAGE_ENDPOINT.*STORAGE_ACCESS_KEY.*STORAGE_SECRET_KEY.*STORAGE_REGION/s);
  });

  it('passes when all STORAGE_* are set', () => {
    expect(() => assertAppServerEnv(makeEnv({}))).not.toThrow();
  });
});

/**
 * `assertStoragePublicEndpointInProduction` — closes the infrastructure
 * footgun where `STORAGE_ENDPOINT=http://storage:9000` (Docker-internal
 * hostname) reaches the browser via presigned URLs the browser cannot
 * resolve, silently breaking every upload until the orphan reaper
 * sweeps it.
 */
describe('assertStoragePublicEndpointInProduction', () => {
  it('throws in production when STORAGE_ENDPOINT is a container-only host and no public override is set', () => {
    expect(() =>
      assertStoragePublicEndpointInProduction(
        makeEnv({
          NODE_ENV: 'production',
          STORAGE_ENDPOINT: 'http://storage:9000',
          STORAGE_PUBLIC_ENDPOINT: undefined,
        }),
      ),
    ).toThrow(/STORAGE_PUBLIC_ENDPOINT/);
  });

  it('passes in production when STORAGE_PUBLIC_ENDPOINT is set', () => {
    expect(() =>
      assertStoragePublicEndpointInProduction(
        makeEnv({
          NODE_ENV: 'production',
          STORAGE_ENDPOINT: 'http://storage:9000',
          STORAGE_PUBLIC_ENDPOINT: 'https://storage.example.com',
        }),
      ),
    ).not.toThrow();
  });

  it('passes in production when STORAGE_ENDPOINT is a public hostname', () => {
    expect(() =>
      assertStoragePublicEndpointInProduction(
        makeEnv({
          NODE_ENV: 'production',
          STORAGE_ENDPOINT: 'https://storage.example.com',
          STORAGE_PUBLIC_ENDPOINT: undefined,
        }),
      ),
    ).not.toThrow();
  });

  it('passes in production when STORAGE_ENDPOINT is an IP literal', () => {
    expect(() =>
      assertStoragePublicEndpointInProduction(
        makeEnv({
          NODE_ENV: 'production',
          STORAGE_ENDPOINT: 'http://10.0.0.5:9000',
          STORAGE_PUBLIC_ENDPOINT: undefined,
        }),
      ),
    ).not.toThrow();
  });

  it('does not throw in development regardless of endpoint shape', () => {
    expect(() =>
      assertStoragePublicEndpointInProduction(
        makeEnv({
          NODE_ENV: 'development',
          STORAGE_ENDPOINT: 'http://storage:9000',
          STORAGE_PUBLIC_ENDPOINT: undefined,
        }),
      ),
    ).not.toThrow();
  });
});

/**
 * Schema-level regression pin for the `${VAR:-}` compose pattern. Docker
 * Compose substitutes an empty string for an unset variable referenced
 * with `:-`, so the container sees `AUDIT_RETENTION_WINDOW_DAYS=""`.
 * Without the preprocess wrapper, `z.coerce.number()` turns "" into 0
 * and `.positive()` rejects — crashing the app at startup. CI caught
 * this after the smoke-test container started failing to boot; this
 * test freezes the fix.
 */
/**
 * BACKUP_AGE_RECIPIENT — public recipient for Layer 2 backup encryption.
 * Schema accepts only a post-quantum recipient (AC-797), so neither a
 * legacy X25519 key nor a private identity pasted by mistake reaches a
 * backup run. Compose forwards
 * `${BACKUP_AGE_RECIPIENT:-}` which materialises as `""` when the operator
 * hasn't sourced secrets.env.age (dev workflows, app-only deploys),
 * so the schema MUST treat the empty string as "not set" — otherwise
 * any non-backup deploy fails env validation and the app won't boot.
 */
describe('envSchema BACKUP_AGE_RECIPIENT handling (#199)', () => {
  const minimal = { DATABASE_URL: 'postgres://unused' };

  it('coerces "" to undefined so app-only deploys (no backup secrets) boot', () => {
    const parsed = envSchema.parse({ ...minimal, BACKUP_AGE_RECIPIENT: '' });
    expect(parsed.BACKUP_AGE_RECIPIENT).toBeUndefined();
  });

  it('accepts a post-quantum recipient (AC-797)', () => {
    const parsed = envSchema.parse({ ...minimal, BACKUP_AGE_RECIPIENT: BACKUP_RECIPIENT });
    expect(parsed.BACKUP_AGE_RECIPIENT).toBe(BACKUP_RECIPIENT);
  });

  it('rejects a legacy X25519 recipient at the deploy pre-flight (AC-797)', () => {
    expect(() =>
      validateEnvAggregated(
        baseAggregatedInput({ BACKUP_AGE_RECIPIENT: ageKeyPair('x25519').recipient }),
      ),
    ).toThrow(/BACKUP_AGE_RECIPIENT must be a post-quantum public age recipient/);
  });

  it('rejects a truncated post-quantum recipient (AC-797)', () => {
    expect(() =>
      envSchema.parse({ ...minimal, BACKUP_AGE_RECIPIENT: BACKUP_RECIPIENT.slice(0, -1) }),
    ).toThrow(/BACKUP_AGE_RECIPIENT must be a post-quantum public age recipient/);
  });

  it('rejects a private identity pasted by mistake (AC-797)', () => {
    expect(() =>
      envSchema.parse({ ...minimal, BACKUP_AGE_RECIPIENT: ageKeyPair('pq').identity }),
    ).toThrow(/BACKUP_AGE_RECIPIENT must be a post-quantum public age recipient/);
  });
});

describe('envSchema BINARY_AGE_RECIPIENT key type (AC-797)', () => {
  const minimal = { DATABASE_URL: 'postgres://unused' };
  const PQ = ageKeyPair('pq').recipient;
  const MESSAGE = /BINARY_AGE_RECIPIENT must be a post-quantum public age recipient/;

  it('accepts a post-quantum recipient', () => {
    expect(envSchema.parse({ ...minimal, BINARY_AGE_RECIPIENT: PQ }).BINARY_AGE_RECIPIENT).toBe(PQ);
  });

  it('rejects a legacy X25519 recipient at boot and at the deploy pre-flight', () => {
    const X25519 = ageKeyPair('x25519').recipient;
    expect(() => envSchema.parse({ ...minimal, BINARY_AGE_RECIPIENT: X25519 })).toThrow(MESSAGE);
    expect(() =>
      validateEnvAggregated(baseAggregatedInput({ BINARY_AGE_RECIPIENT: X25519 })),
    ).toThrow(MESSAGE);
  });

  it('rejects a truncated post-quantum recipient', () => {
    expect(() => envSchema.parse({ ...minimal, BINARY_AGE_RECIPIENT: PQ.slice(0, -1) })).toThrow(
      MESSAGE,
    );
  });
});

describe('envSchema ATTACHMENT_ORPHAN_REAPER_TTL_MINUTES (AC-798)', () => {
  const minimal = { DATABASE_URL: 'postgres://unused' };

  it('refuses a TTL that leaves no time to sign an upload', () => {
    expect(() =>
      envSchema.parse({ ...minimal, ATTACHMENT_ORPHAN_REAPER_TTL_MINUTES: '1' }),
    ).toThrow('must be at least 2 minutes');
    expect(
      envSchema.parse({ ...minimal, ATTACHMENT_ORPHAN_REAPER_TTL_MINUTES: '2' })
        .ATTACHMENT_ORPHAN_REAPER_TTL_MINUTES,
    ).toBe(2);
  });
});

describe('envSchema BINARY_AGE_RETIRED_RECIPIENTS handling (#554)', () => {
  const minimal = { DATABASE_URL: 'postgres://unused' };
  const R1 = 'age15nf2qq4znfwup9khgjk0rdgp5wg9vx33fngc727m3zdkctq29djqyr9su6';
  const R2 = 'age1u9nz02vl6zkushsq0e8lrg24ak8285whxdeu4fffu8m3wzzdmq2s6w3mn5';
  const PQ_RETIRED = ageKeyPair('pq').recipient;

  it('parses unset and "" (compose `${VAR:-}`) as no retired keys', () => {
    expect(envSchema.parse(minimal).BINARY_AGE_RETIRED_RECIPIENTS).toEqual([]);
    expect(
      envSchema.parse({ ...minimal, BINARY_AGE_RETIRED_RECIPIENTS: '' })
        .BINARY_AGE_RETIRED_RECIPIENTS,
    ).toEqual([]);
  });

  it('parses a comma-separated list, trimming whitespace around entries', () => {
    const parsed = envSchema.parse({ ...minimal, BINARY_AGE_RETIRED_RECIPIENTS: ` ${R1} , ${R2}` });
    expect(parsed.BINARY_AGE_RETIRED_RECIPIENTS).toEqual([R1, R2]);
  });

  it('AC-438: accepts retired recipients of either key type', () => {
    const parsed = envSchema.parse({
      ...minimal,
      BINARY_AGE_RETIRED_RECIPIENTS: `${R1},${PQ_RETIRED}`,
    });
    expect(parsed.BINARY_AGE_RETIRED_RECIPIENTS).toEqual([R1, PQ_RETIRED]);
  });

  it('rejects a private identity pasted by mistake', () => {
    expect(() =>
      envSchema.parse({
        ...minimal,
        BINARY_AGE_RETIRED_RECIPIENTS: `${R1},AGE-SECRET-KEY-1QQPQQS4M3Q4HMNAWPV4TXMFQ8YUL9G6X5RKTZ8KLZ9TYUZZTJVHWQRYR9SU`,
      }),
    ).toThrow(/BINARY_AGE_RETIRED_RECIPIENTS/);
  });

  it('rejects a truncated recipient', () => {
    expect(() =>
      envSchema.parse({ ...minimal, BINARY_AGE_RETIRED_RECIPIENTS: R1.slice(0, 20) }),
    ).toThrow(/BINARY_AGE_RETIRED_RECIPIENTS/);
  });

  it('rejects a private identity as the active recipient, before it reaches a log line', () => {
    expect(() =>
      envSchema.parse({
        ...minimal,
        BINARY_AGE_RECIPIENT:
          'AGE-SECRET-KEY-1QQPQQS4M3Q4HMNAWPV4TXMFQ8YUL9G6X5RKTZ8KLZ9TYUZZTJVHWQRYR9SU',
      }),
    ).toThrow(/BINARY_AGE_RECIPIENT must be a post-quantum public age recipient/);
  });

  it('rejects an empty entry (stray comma)', () => {
    expect(() =>
      envSchema.parse({ ...minimal, BINARY_AGE_RETIRED_RECIPIENTS: `${R1},,${R2}` }),
    ).toThrow(/BINARY_AGE_RETIRED_RECIPIENTS/);
  });
});

describe('envSchema AUDIT_RETENTION_WINDOW_DAYS empty-string handling', () => {
  const minimal = { DATABASE_URL: 'postgres://unused' };

  it('coerces "" to undefined so the build-time default applies', () => {
    const parsed = envSchema.parse({ ...minimal, AUDIT_RETENTION_WINDOW_DAYS: '' });
    expect(parsed.AUDIT_RETENTION_WINDOW_DAYS).toBeUndefined();
  });

  it('parses a positive integer string', () => {
    const parsed = envSchema.parse({ ...minimal, AUDIT_RETENTION_WINDOW_DAYS: '30' });
    expect(parsed.AUDIT_RETENTION_WINDOW_DAYS).toBe(30);
  });

  it('still rejects 0 and negatives', () => {
    expect(() => envSchema.parse({ ...minimal, AUDIT_RETENTION_WINDOW_DAYS: '0' })).toThrow();
    expect(() => envSchema.parse({ ...minimal, AUDIT_RETENTION_WINDOW_DAYS: '-5' })).toThrow();
  });
});

// ADR-0016 § Decision: the model defaults to DEFAULT_LLM_MODEL. Compose
// forwards an unset one as "".
describe('envSchema OPENROUTER_MODEL', () => {
  const minimal = { NODE_ENV: 'development', DATABASE_URL: 'postgres://x' };

  it.each([undefined, ''])('%j: the default model', (value) => {
    expect(envSchema.parse({ ...minimal, OPENROUTER_MODEL: value }).OPENROUTER_MODEL).toBe(
      DEFAULT_LLM_MODEL,
    );
  });
});

/**
 * SSE_HEARTBEAT_INTERVAL_MS — bounded heartbeat cadence per
 * architecture.md §12.2 (default 25 s; 1 s … 600 s). Bounds reject
 * pathological values (1 ms heartbeat flood, 23-day silence) at boot
 * rather than at runtime when the proxy starts dropping connections
 * the operator did not realise were misconfigured.
 */
describe('envSchema SSE_HEARTBEAT_INTERVAL_MS handling', () => {
  const minimal = { DATABASE_URL: 'postgres://unused' };

  it('applies the 25 000 ms default when absent', () => {
    const parsed = envSchema.parse({ ...minimal });
    expect(parsed.SSE_HEARTBEAT_INTERVAL_MS).toBe(25_000);
  });

  it('coerces "" to undefined so the default applies', () => {
    const parsed = envSchema.parse({ ...minimal, SSE_HEARTBEAT_INTERVAL_MS: '' });
    expect(parsed.SSE_HEARTBEAT_INTERVAL_MS).toBe(25_000);
  });

  it('parses an integer string within bounds', () => {
    const parsed = envSchema.parse({ ...minimal, SSE_HEARTBEAT_INTERVAL_MS: '5000' });
    expect(parsed.SSE_HEARTBEAT_INTERVAL_MS).toBe(5_000);
  });

  it('accepts the inclusive lower bound (1 s)', () => {
    const parsed = envSchema.parse({ ...minimal, SSE_HEARTBEAT_INTERVAL_MS: '1000' });
    expect(parsed.SSE_HEARTBEAT_INTERVAL_MS).toBe(1_000);
  });

  it('accepts the inclusive upper bound (600 s)', () => {
    const parsed = envSchema.parse({ ...minimal, SSE_HEARTBEAT_INTERVAL_MS: '600000' });
    expect(parsed.SSE_HEARTBEAT_INTERVAL_MS).toBe(600_000);
  });

  it('rejects values below the lower bound', () => {
    expect(() => envSchema.parse({ ...minimal, SSE_HEARTBEAT_INTERVAL_MS: '999' })).toThrow();
  });

  it('rejects values above the upper bound', () => {
    expect(() => envSchema.parse({ ...minimal, SSE_HEARTBEAT_INTERVAL_MS: '600001' })).toThrow();
  });

  it('rejects 0, negatives, fractions, and non-numeric input', () => {
    expect(() => envSchema.parse({ ...minimal, SSE_HEARTBEAT_INTERVAL_MS: '0' })).toThrow();
    expect(() => envSchema.parse({ ...minimal, SSE_HEARTBEAT_INTERVAL_MS: '-1' })).toThrow();
    expect(() => envSchema.parse({ ...minimal, SSE_HEARTBEAT_INTERVAL_MS: '3.5' })).toThrow();
    expect(() => envSchema.parse({ ...minimal, SSE_HEARTBEAT_INTERVAL_MS: 'abc' })).toThrow();
  });
});

/**
 * Call-site pins — the pure-function tests above exercise the guards, but
 * they do not exercise the *wiring* in start.ts. A regression that deletes
 * a guard's call from start.ts would still leave every unit test of that
 * guard green, because the function itself is unchanged. This suite reads
 * start.ts as a source file and asserts the call sites below are present,
 * so those refuse-to-start promises cannot silently detach from the binary.
 *
 * Option (c) from the consolidation residuals task: a stronger pin would
 * dynamic-import start.ts after stubbing process.env, but start.ts
 * self-invokes on import (it performs DB migrations, seeds, listens).
 * Gating the self-invoke behind an "is-main-module" check would be a
 * behavior change for the production entry point, which the scope of this
 * task forbids. Source-string pinning is the minimum-invasive way to make
 * this regression loud.
 */
describe('start.ts call-site pins for the startup guards', () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const startTsPath = path.resolve(__dirname, '../start.ts');
  const startSource = readFileSync(startTsPath, 'utf8');

  /**
   * Strip // line comments and block comments before matching so a
   * comment mentioning a guard does not satisfy its pin.
   * This is a deliberate simple regex-strip, not a full TS parser — the
   * start.ts file is small and does not contain comment-like literals in
   * strings that would confuse it.
   */
  const stripped = startSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

  it('calls assertStoragePublicEndpointInProduction with a non-empty argument', () => {
    // Parallel pin for the storage-endpoint guard. A regression that
    // drops the call from start.ts would let a misconfigured deploy boot
    // — uploads would silently fail against an unreachable presigned
    // URL (the exact defect this guard exists to prevent).
    const callPattern = /\bassertStoragePublicEndpointInProduction\s*\(\s*\S[^)]*\)/;
    expect(stripped).toMatch(callPattern);
  });

  // AC-774: the start refuses a production deployment without backup.
  it('calls assertBackupInProduction with the validated env', () => {
    expect(stripped).toMatch(/\bassertBackupInProduction\s*\(\s*env\s*\)/);
  });

  // ARCHITECTURE.md § Request Lifecycle, "Client IP": production refuses
  // to start without TRUSTED_PROXY_CIDRS.
  it('calls assertTrustedProxyInProduction with the validated env', () => {
    expect(stripped).toMatch(/\bassertTrustedProxyInProduction\s*\(\s*env\s*\)/);
  });

  // #1154: the app server refuses to start without the storage
  // credentials or BINARY_AGE_RECIPIENT.
  it('calls assertAppServerEnv with the validated env', () => {
    expect(stripped).toMatch(/\bassertAppServerEnv\s*\(\s*env\s*\)/);
  });

  // The probe's rejection must reach start()'s caller unhandled: a chained
  // .catch() or an enclosing try in start() would let a failing bucket boot.
  it('AC-236, AC-237: a failing bucket-safety probe refuses to start — awaited unguarded before listen(), start() rejection exits 1', () => {
    const body = stripped.slice(stripped.search(/\basync\s+function\s+start\s*\(/));
    const probe = body.search(/\bawait\s+assertStorageBucketSafe\s*\(\s*\w+\s*,?\s*\)\s*;/);
    expect(probe, 'unchained `await assertStorageBucketSafe(…);` not found').toBeGreaterThan(0);
    expect(probe).toBeLessThan(body.search(/\.listen\s*\(/));

    // Block openers enclosing the probe; none may be a `try`.
    const open: boolean[] = [];
    for (const m of body.slice(0, probe).matchAll(/(\btry\s*)?\{|\}/g)) {
      if (m[0] === '}') open.pop();
      else open.push(m[1] !== undefined);
    }
    expect(open.length, 'probe is not inside start()').toBeGreaterThan(0);
    expect(open, 'probe sits inside a try block').not.toContain(true);

    expect(stripped).toMatch(
      /\bstart\(\)\s*\.catch\(\s*\(\w*\)\s*=>\s*\{(?:(?!\n\}\);)[^])*\bprocess\.exit\(1\)/,
    );
  });

  // Same technique as the guard above: the reaper module owns the sweep
  // logic (unit-tested in session-reaper.test.ts), but the wiring in
  // start.ts is what actually schedules it in the running binary. A
  // regression that drops the call or feeds a literal 60 instead of the
  // validated env value would leave the unit tests green. This pin catches
  // the detachment.
  it('passes env.SESSION_CLEANUP_INTERVAL_MINUTES to startSessionReaper', () => {
    expect(stripped).toMatch(/\bstartSessionReaper\s*\(/);
    expect(stripped).toMatch(/intervalMinutes\s*:\s*env\.SESSION_CLEANUP_INTERVAL_MINUTES\b/);
  });

  it('AC-663, AC-667: starts the threshold monitor with the declared capacity', () => {
    expect(stripped).toMatch(
      /=\s*startThresholdMonitorScheduler\(\{[^}]*\bquotaGb:\s*env\.STORAGE_QUOTA_GB,/,
    );
  });

  it('start.ts wires startAuditRetentionScheduler to the retention env vars', () => {
    expect(stripped).toMatch(/\bstartAuditRetentionScheduler\s*\(/);
    expect(stripped).toMatch(/\benv\.AUDIT_RETENTION_INTERVAL_MINUTES\b/);
    expect(stripped).toMatch(/\benv\.AUDIT_RETENTION_WINDOW_DAYS\b/);
  });
});

// ---------------------------------------------------------------------
// Schema bypass cleanups (issue #139) — pin the typed-
// schema home of two reads that previously lived as raw `process.env`
// access:
//
//   1. `LOGIN_RATE_LIMIT_MAX` — now a positive-int schema field with no
//      default. `src/server/config/index.ts:getRateLimit()` resolves it
//      via `getEnv()`. Missing values keep the build-time env-aware
//      default in place.
//
//   2. The database password — the dev-defaults guard moved from
//      `start.ts:rejectDevCredentials()` into `env.ts`
//      (`assertNoDevCredentials`), folded into the aggregated
//      `validateEnvAggregated()` error from AC-231 so every entry point
//      (start.ts and backup-runner.ts) shares one guard.
// ---------------------------------------------------------------------

describe('LOGIN_RATE_LIMIT_MAX in schema', () => {
  const minimal = { DATABASE_URL: 'postgres://unused' };

  it('accepts a positive integer string', () => {
    // Arrange — same fixture as the AUDIT_RETENTION_WINDOW_DAYS block;
    // a single required-without-default field plus the candidate.
    // Act — parse with a positive-int override.
    const parsed = envSchema.parse({ ...minimal, LOGIN_RATE_LIMIT_MAX: '15' });
    // Assert — the schema coerces to number and surfaces it on the
    // typed `Env`. Using `as` here because the impl phase decides
    // whether the field is `number | undefined` or has a default.
    expect((parsed as unknown as { LOGIN_RATE_LIMIT_MAX?: number }).LOGIN_RATE_LIMIT_MAX).toBe(15);
  });

  it('rejects zero', () => {
    expect(() => envSchema.parse({ ...minimal, LOGIN_RATE_LIMIT_MAX: '0' })).toThrow();
  });

  it('rejects negative integers', () => {
    expect(() => envSchema.parse({ ...minimal, LOGIN_RATE_LIMIT_MAX: '-5' })).toThrow();
  });

  it('rejects non-numeric strings', () => {
    expect(() => envSchema.parse({ ...minimal, LOGIN_RATE_LIMIT_MAX: 'lots' })).toThrow();
  });

  it('rejects fractional numbers (must be int)', () => {
    // `z.coerce.number()` alone accepts "3.5"; the schema must apply
    // `.int()` so the rate-limit ceiling is a count, not a rate.
    expect(() => envSchema.parse({ ...minimal, LOGIN_RATE_LIMIT_MAX: '3.5' })).toThrow();
  });

  it('treats absence as undefined so the build-time default applies', () => {
    const parsed = envSchema.parse(minimal);
    expect(
      (parsed as unknown as { LOGIN_RATE_LIMIT_MAX?: number }).LOGIN_RATE_LIMIT_MAX,
    ).toBeUndefined();
  });

  it('coerces "" to undefined (compose `${VAR:-}` pattern)', () => {
    // Same edge case as AUDIT_RETENTION_WINDOW_DAYS — docker compose
    // forwards an unset var as the empty string; the preprocess wrapper
    // must collapse "" to undefined so the build-time default still
    // applies. Without the wrapper, z.coerce.number() turns "" into 0
    // and .positive() rejects, crashing the deploy.
    const parsed = envSchema.parse({ ...minimal, LOGIN_RATE_LIMIT_MAX: '' });
    expect(
      (parsed as unknown as { LOGIN_RATE_LIMIT_MAX?: number }).LOGIN_RATE_LIMIT_MAX,
    ).toBeUndefined();
  });
});

describe('dev-default credentials guard in env.ts', () => {
  /**
   * Minimal valid prod-shaped env. Each test in this block layers a
   * dev-default credential on top to assert that single fault trips
   * the guard.
   */
  function prodInput(extra: Record<string, string>): Record<string, string | undefined> {
    return {
      NODE_ENV: 'production',
      DATABASE_URL: 'postgres://prod',
      STORAGE_ENDPOINT: 'https://storage.example.com',
      STORAGE_PUBLIC_ENDPOINT: 'https://storage.example.com',
      STORAGE_ACCESS_KEY: 'ak',
      STORAGE_SECRET_KEY: 'sk',
      STORAGE_BUCKET: 'pm',
      STORAGE_REGION: 'us-east-1',
      // App-server presence requirement (ADR-0024). Tests in this block
      // exercise the dev-default credentials guard, not the binary-age
      // wiring; a placeholder keeps the unrelated guard from tripping.
      BINARY_AGE_RECIPIENT: PLACEHOLDER_BINARY_RECIPIENT,
      // Reverse-proxy trust boundary, required in production. Present so
      // this block's arms trip only the dev-default credential guard.
      TRUSTED_PROXY_CIDRS: '172.16.0.0/16',
      ...extra,
    };
  }

  const withPassword = (password: string) => ({
    DATABASE_URL: `postgresql://pm:${password}@db:5432/projekt_manager`,
  });

  it.each(['postgres', 'devpassword'])('refuses the password "%s" in production', (password) => {
    expect(() => validateEnvAggregated(prodInput(withPassword(password)))).toThrow(
      /POSTGRES_PASSWORD/,
    );
  });

  it('refuses it on the boot path too, which the backup service shares', () => {
    withProcessEnv({ NODE_ENV: 'production', ...withPassword('changeme') }, () => {
      expect(() => validateEnvRuntime()).toThrow(/POSTGRES_PASSWORD/);
    });
  });

  it('aggregates the dev-credentials offence with other validation issues', () => {
    // Arrange — a prod input with a dev-default password AND a separate
    // safety-guard offence (no proxy trust boundary). A non-aggregated
    // validator would throw on whichever is checked first; the contract
    // requires both names in the same error.

    const input = prodInput({
      ...withPassword('postgres'),
      TRUSTED_PROXY_CIDRS: '',
    });

    // Act + Assert.
    let captured: unknown = null;
    try {
      validateEnvAggregated(input);
    } catch (err) {
      captured = err;
    }
    expect(
      captured,
      'expected validateEnv to throw on combined dev-default + missing proxy trust',
    ).toBeTruthy();
    const message = captured instanceof Error ? captured.message : String(captured ?? '');
    expect(message).toContain('POSTGRES_PASSWORD');
    expect(message).toContain('TRUSTED_PROXY_CIDRS');
  });

  it('does NOT throw outside production', () => {
    const input = prodInput(withPassword('postgres'));
    input.NODE_ENV = 'development';
    expect(() => validateEnvAggregated(input)).not.toThrow();
  });
});

// ---------------------------------------------------------------------
// Guard agreement (#143 follow-up A-3) — for any input that trips a
// single guard, the typed-Env throw helper and the aggregated validator
// MUST surface the same canonical message text. The guards now share a
// single predicate body per check; these tests pin that contract so a
// regression that splits the implementations again (re-introducing the
// drift mode flagged in #143) fails loud.
//
// Each test's throw helper isolates one guard and captures its message,
// then asserts the aggregator's message contains it verbatim. Containment (not equality) is required
// because the aggregator wraps with "Environment validation failed:\n
// - <message>" — so the message body must appear inside the
// aggregated error.
// ---------------------------------------------------------------------

describe('guard predicates: throw helper and aggregator agree', () => {
  /** Capture an Error message from a throwing call; null if it didn't throw. */
  function captureMessage(fn: () => unknown): string | null {
    try {
      fn();
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  it('checkAppServerEnv: same message in throw and aggregated paths', () => {
    // Input that ONLY trips app-server presence. NODE_ENV=test so every
    // production-only guard (trusted proxy, backup, container host) stays
    // quiet. Every
    // app-server-required var the guard inspects is undefined so the
    // message lists the full set in both paths.
    const env = makeEnv({
      NODE_ENV: 'test',
      STORAGE_ENDPOINT: undefined,
      STORAGE_ACCESS_KEY: undefined,
      STORAGE_SECRET_KEY: undefined,
      STORAGE_REGION: undefined,
      BINARY_AGE_RECIPIENT: undefined,
    });
    const throwMsg = captureMessage(() => assertAppServerEnv(env));
    expect(throwMsg, 'expected assertAppServerEnv to throw').not.toBeNull();

    const aggregatedMsg = captureMessage(() =>
      validateEnvAggregated({
        NODE_ENV: 'test',
        DATABASE_URL: 'postgres://test',
      }),
    );
    expect(aggregatedMsg, 'expected validateEnvAggregated to throw').not.toBeNull();
    expect(aggregatedMsg).toContain(throwMsg!);
  });

  it('checkStoragePublicEndpointInProduction: same message in throw and aggregated paths', () => {
    // The throw helper isolates the container-host guard (STORAGE_ENDPOINT
    // is a container-only host without a public override); the aggregated
    // message only has to contain its message.
    const env = makeEnv({
      NODE_ENV: 'production',
      STORAGE_ENDPOINT: 'http://storage:9000',
      STORAGE_PUBLIC_ENDPOINT: undefined,
      STORAGE_ACCESS_KEY: 'ak',
      STORAGE_SECRET_KEY: 'sk',
    });
    const throwMsg = captureMessage(() => assertStoragePublicEndpointInProduction(env));
    expect(throwMsg, 'expected assertStoragePublicEndpointInProduction to throw').not.toBeNull();

    const aggregatedMsg = captureMessage(() =>
      validateEnvAggregated({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgres://prod',
        STORAGE_ENDPOINT: 'http://storage:9000',
        STORAGE_ACCESS_KEY: 'ak',
        STORAGE_SECRET_KEY: 'sk',
        STORAGE_BUCKET: 'pm',
        TRUSTED_PROXY_CIDRS: '172.16.0.0/16',
      }),
    );
    expect(aggregatedMsg, 'expected validateEnvAggregated to throw').not.toBeNull();
    expect(aggregatedMsg).toContain(throwMsg!);
  });

  it('checkTrustedProxyInProduction: same message in throw and aggregated paths', () => {
    // The throw helper isolates the reverse-proxy guard (makeEnv leaves
    // TRUSTED_PROXY_CIDRS undefined); the aggregated message only has to
    // contain its message.
    const env = makeEnv({
      NODE_ENV: 'production',
      STORAGE_ENDPOINT: 'https://storage.example.com',
      STORAGE_PUBLIC_ENDPOINT: 'https://storage.example.com',
      STORAGE_ACCESS_KEY: 'ak',
      STORAGE_SECRET_KEY: 'sk',
    });
    const throwMsg = captureMessage(() => assertTrustedProxyInProduction(env));
    expect(throwMsg, 'expected assertTrustedProxyInProduction to throw').not.toBeNull();

    const aggregatedMsg = captureMessage(() =>
      validateEnvAggregated({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgres://prod',
        STORAGE_ENDPOINT: 'https://storage.example.com',
        STORAGE_PUBLIC_ENDPOINT: 'https://storage.example.com',
        STORAGE_ACCESS_KEY: 'ak',
        STORAGE_SECRET_KEY: 'sk',
        STORAGE_BUCKET: 'pm',
      }),
    );
    expect(aggregatedMsg, 'expected validateEnvAggregated to throw').not.toBeNull();
    expect(aggregatedMsg).toContain(throwMsg!);
  });
});

// ---------------------------------------------------------------------
// Deploy-preflight-only guards (#245). Two checks that run in the
// aggregated path (validateEnvAggregated → CROSS_FIELD_GUARDS) but NOT
// on the boot path (validateEnvRuntime, runAllGuards:false). The
// asymmetry is deliberate: ADR-0010 requires the boot path to stay a
// DB-gated no-op on a populated users table (so leftover/invalid
// BOOTSTRAP_ADMIN_* vars after the first-run ritual do not crash a
// restart), while the non-destructive deploy preflight enforces them
// strictly before `docker compose up` recreates containers.
//
// `baseAggregatedInput` is a fully valid prod input so each arm trips
// ONLY the guard under test. Note compose forwards these as
// `${VAR:-}`, so an unconfigured var arrives as "" (empty string), not
// undefined — the guards must treat "" / whitespace as "not set" or
// every ordinary deploy would fail the preflight.
// ---------------------------------------------------------------------
function baseAggregatedInput(extra: Record<string, string>): Record<string, string | undefined> {
  return {
    NODE_ENV: 'production',
    DATABASE_URL: 'postgres://prod',
    STORAGE_ENDPOINT: 'https://storage.example.com',
    STORAGE_PUBLIC_ENDPOINT: 'https://storage.example.com',
    STORAGE_ACCESS_KEY: 'ak',
    STORAGE_SECRET_KEY: 'sk',
    STORAGE_BUCKET: 'pm',
    STORAGE_REGION: 'us-east-1',
    BINARY_AGE_RECIPIENT: PLACEHOLDER_BINARY_RECIPIENT,
    // Required in production (checkTrustedProxyInProduction). Part of the
    // "fully valid prod input" baseline so each arm trips only its guard.
    TRUSTED_PROXY_CIDRS: '172.16.0.0/16',
    ...PROD_BACKUP_VALUES,
    ...extra,
  };
}

/**
 * Run `fn` with the given process.env overrides applied, then restore
 * the original environment. `undefined` deletes a key. Used to exercise
 * the boot path (`validateEnvRuntime` reads process.env) in isolation.
 */
function withProcessEnv(overrides: Record<string, string | undefined>, fn: () => void): void {
  const snapshot = { ...process.env };
  try {
    for (const [k, v] of Object.entries(overrides)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fn();
  } finally {
    for (const k of Object.keys(process.env)) {
      if (!(k in snapshot)) delete process.env[k];
    }
    Object.assign(process.env, snapshot);
  }
}

describe('checkBootstrapCredentials guard (deploy preflight, #245)', () => {
  // A non-common password well within the 8..72 policy window.
  const STRONG = 'Zq7mP2wXn4kT';

  it('throws when only BOOTSTRAP_ADMIN_USERNAME is set, naming the missing password', () => {
    expect(() =>
      validateEnvAggregated(baseAggregatedInput({ BOOTSTRAP_ADMIN_USERNAME: 'admin' })),
    ).toThrow(/BOOTSTRAP_ADMIN_PASSWORD/);
  });

  it('throws when only BOOTSTRAP_ADMIN_PASSWORD is set, naming the missing username', () => {
    expect(() =>
      validateEnvAggregated(baseAggregatedInput({ BOOTSTRAP_ADMIN_PASSWORD: STRONG })),
    ).toThrow(/BOOTSTRAP_ADMIN_USERNAME/);
  });

  it('throws when the bootstrap password is shorter than the policy minimum', () => {
    expect(() =>
      validateEnvAggregated(
        baseAggregatedInput({
          BOOTSTRAP_ADMIN_USERNAME: 'admin',
          BOOTSTRAP_ADMIN_PASSWORD: 'short',
        }),
      ),
    ).toThrow(/BOOTSTRAP_ADMIN_PASSWORD must be at least 8 characters/);
  });

  it('throws when the bootstrap password exceeds the 72-byte bcrypt limit', () => {
    expect(() =>
      validateEnvAggregated(
        baseAggregatedInput({
          BOOTSTRAP_ADMIN_USERNAME: 'admin',
          BOOTSTRAP_ADMIN_PASSWORD: 'a'.repeat(73),
        }),
      ),
    ).toThrow(/BOOTSTRAP_ADMIN_PASSWORD must not exceed 72 bytes/);
  });

  it('throws when the bootstrap password is in the common-password blocklist', () => {
    expect(() =>
      validateEnvAggregated(
        baseAggregatedInput({
          BOOTSTRAP_ADMIN_USERNAME: 'admin',
          BOOTSTRAP_ADMIN_PASSWORD: 'password',
        }),
      ),
    ).toThrow(/BOOTSTRAP_ADMIN_PASSWORD is in the common-password blocklist/);
  });

  it('accepts a valid username + strong-password pairing', () => {
    expect(() =>
      validateEnvAggregated(
        baseAggregatedInput({
          BOOTSTRAP_ADMIN_USERNAME: 'admin',
          BOOTSTRAP_ADMIN_PASSWORD: STRONG,
        }),
      ),
    ).not.toThrow();
  });

  it('treats compose-forwarded empty strings as "no bootstrap configured"', () => {
    // The trap: docker-compose forwards `${BOOTSTRAP_ADMIN_USERNAME:-}` /
    // `${BOOTSTRAP_ADMIN_PASSWORD:-}`, so a deploy that never configured
    // bootstrap sends "" for both. A naive presence check would read ""
    // as "set" and fail every ordinary deploy.
    expect(() =>
      validateEnvAggregated(
        baseAggregatedInput({ BOOTSTRAP_ADMIN_USERNAME: '', BOOTSTRAP_ADMIN_PASSWORD: '' }),
      ),
    ).not.toThrow();
  });

  it('treats a whitespace-only username as unset (mirrors bootstrap.ts trim)', () => {
    // bootstrap.ts normalizes the username with .trim(); the preflight
    // guard must agree, else preflight and boot disagree on what "set"
    // means. A whitespace username with a real password is half-config.
    expect(() =>
      validateEnvAggregated(
        baseAggregatedInput({
          BOOTSTRAP_ADMIN_USERNAME: '   ',
          BOOTSTRAP_ADMIN_PASSWORD: STRONG,
        }),
      ),
    ).toThrow(/BOOTSTRAP_ADMIN_USERNAME/);
  });

  it('does NOT run on the boot path (validateEnvRuntime) — half-config passes', () => {
    // ADR-0010: a populated DB makes bootstrap a no-op regardless of env
    // vars, so the boot path must NOT reject leftover half-config. The
    // guard lives only in CROSS_FIELD_GUARDS (runAllGuards:true), which
    // validateEnvRuntime skips.
    withProcessEnv(
      {
        DATABASE_URL: 'postgres://unused',
        BOOTSTRAP_ADMIN_USERNAME: 'admin',
        BOOTSTRAP_ADMIN_PASSWORD: undefined,
      },
      () => {
        expect(() => validateEnvRuntime()).not.toThrow();
      },
    );
  });
});

describe('checkVapidKeyShape guard (deploy preflight, #245)', () => {
  // 32-byte P-256 scalar (all 0x01) → valid shape, derives a public key.
  const VALID_VAPID_KEY = Buffer.alloc(32, 1).toString('base64url');

  it('throws when VAPID_PRIVATE_KEY is the wrong byte length', () => {
    // 'AQEB' decodes to 3 bytes, not the required 32.
    expect(() => validateEnvAggregated(baseAggregatedInput({ VAPID_PRIVATE_KEY: 'AQEB' }))).toThrow(
      /VAPID_PRIVATE_KEY/,
    );
  });

  it('accepts a well-formed 32-byte P-256 private key', () => {
    expect(() =>
      validateEnvAggregated(baseAggregatedInput({ VAPID_PRIVATE_KEY: VALID_VAPID_KEY })),
    ).not.toThrow();
  });

  it('treats a compose-forwarded empty string as "push not configured"', () => {
    // Same trap as bootstrap: `${VAPID_PRIVATE_KEY:-}` sends "" when push
    // is unconfigured. derivePublicKey("") would throw on 0 bytes.
    expect(() =>
      validateEnvAggregated(baseAggregatedInput({ VAPID_PRIVATE_KEY: '' })),
    ).not.toThrow();
  });

  it('treats a whitespace-only key as unset (mirrors resolveVapidKeyMaterial trim)', () => {
    expect(() =>
      validateEnvAggregated(baseAggregatedInput({ VAPID_PRIVATE_KEY: '   ' })),
    ).not.toThrow();
  });

  it('does NOT run on the boot path (validateEnvRuntime)', () => {
    // The boot path resolves VAPID material via resolveVapidKeyMaterial,
    // which has its own malformed-key throw. The preflight shape guard is
    // aggregated-path-only, so a malformed key must not trip the runtime
    // schema validation itself.
    withProcessEnv({ DATABASE_URL: 'postgres://unused', VAPID_PRIVATE_KEY: 'AQEB' }, () => {
      expect(() => validateEnvRuntime()).not.toThrow();
    });
  });
});

describe('AC-231: the deploy check refuses a VAPID_SUBJECT that web-push refuses', () => {
  const { publicKey, privateKey } = webpush.generateVAPIDKeys();
  const webPushTakes = (subject: string): boolean => {
    try {
      webpush.getVapidHeaders('https://push.example', subject, publicKey, privateKey, 'aes128gcm');
      return true;
    } catch {
      return false;
    }
  };

  it.each([
    ['mailto:admin@example.com', true],
    ['https://example.com/contact', true],
    ['admin@example.com', false],
    ['http://example.com', false],
  ])('%s: taken = %s', (subject, taken) => {
    expect(webPushTakes(subject)).toBe(taken);
    const check = () =>
      validateEnvAggregated(
        baseAggregatedInput({ VAPID_PRIVATE_KEY: privateKey, VAPID_SUBJECT: subject }),
      );
    if (taken) expect(check).not.toThrow();
    else expect(check).toThrow(/VAPID_SUBJECT/);
  });
});

// ---------------------------------------------------------------------
// Backup presence guard — runs on both the deploy pre-flight and the
// boot path, unlike the preflight-only guards above.
// ---------------------------------------------------------------------
describe('AC-774: a production deployment without backup configuration refuses to start', () => {
  const BACKUP_KEYS = Object.keys(PROD_BACKUP_VALUES) as (keyof typeof PROD_BACKUP_VALUES)[];

  it.each(BACKUP_KEYS)('the deploy pre-flight names a missing %s', (key) => {
    expect(() => validateEnvAggregated(baseAggregatedInput({ [key]: '' }))).toThrow(
      new RegExp(`\\b${key}\\b`),
    );
  });

  it.each(BACKUP_KEYS)('the start names a missing %s', (key) => {
    const env = makeEnv({ ...PROD_BACKUP_VALUES, [key]: undefined });
    expect(() => assertBackupInProduction(env)).toThrow(new RegExp(`\\b${key}\\b`));
  });

  it('accepts a production deployment with every backup value set', () => {
    expect(() => validateEnvAggregated(baseAggregatedInput({}))).not.toThrow();
    expect(() => assertBackupInProduction(makeEnv(PROD_BACKUP_VALUES))).not.toThrow();
  });

  it.each(['development', 'test'] as const)('does not require backup under NODE_ENV=%s', (mode) => {
    expect(() => assertBackupInProduction(makeEnv({ NODE_ENV: mode }))).not.toThrow();
  });
});
