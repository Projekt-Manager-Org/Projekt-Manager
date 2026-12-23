/**
 * Boot-time bucket-safety probe and capability self-test — unit tests for
 * the pure validator, the orchestrator and the storage client's reading of
 * the provider's answers to the bucket-config reads and the capability
 * probe (S3 `send` mocked), plus one integration test confirming the real
 * emulator surface satisfies the canonical shape that init-storage.sh produces.
 *
 * The validator is the load-bearing logic; the IO method on the storage
 * client just shapes SDK output into the snapshot shape. Table-driven
 * here — every fail-path documented at the call site doubles as a test
 * row, so a future regression that softens a failure into a warning (or
 * vice versa) trips a specific case.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  GetBucketLifecycleConfigurationCommand,
  GetBucketVersioningCommand,
  GetObjectLockConfigurationCommand,
  S3Client,
  type BucketVersioningStatus,
  type LifecycleRule,
  type ObjectLockRetentionMode,
} from '@aws-sdk/client-s3';
import {
  evaluateBucketSafety,
  assertStorageBucketSafe,
  type BucketSafetyConfig,
  type CapabilityProbeResult,
  type LifecycleRuleSnapshot,
} from '../storage/safety.js';
import { createStorageClientFromEnv } from '../storage/fromEnv.js';
import { getEnv } from '../config/env.js';

// ---------------------------------------------------------------------
// Fixtures — start from the canonical shape, mutate per-case.
// ---------------------------------------------------------------------

const CANONICAL_RULE: LifecycleRuleSnapshot = {
  id: 'reap-hidden-versions',
  status: 'Enabled',
  prefix: '',
  hasTagFilter: false,
  noncurrentDays: 2,
  expireDeleteMarker: true,
  hasExpirationDays: false,
  hasExpirationDate: false,
  hasTransitions: false,
  hasNoncurrentTransitions: false,
  hasAbortMpu: false,
};

const CANONICAL_CONFIG: BucketSafetyConfig = {
  versioningEnabled: true,
  objectLock: { enabled: true, defaultMode: 'COMPLIANCE', defaultDays: 1 },
  lifecycleRules: [CANONICAL_RULE],
};

function withRule(patch: Partial<LifecycleRuleSnapshot>): BucketSafetyConfig {
  return {
    ...CANONICAL_CONFIG,
    lifecycleRules: [{ ...CANONICAL_RULE, ...patch }],
  };
}

// ---------------------------------------------------------------------
// evaluateBucketSafety — pure validator.
// ---------------------------------------------------------------------

describe('evaluateBucketSafety — happy path', () => {
  it('passes the canonical configuration', () => {
    const verdict = evaluateBucketSafety(CANONICAL_CONFIG);
    expect(verdict).toEqual({ ok: true });
  });

  it('passes when R = L', () => {
    const verdict = evaluateBucketSafety({
      ...CANONICAL_CONFIG,
      objectLock: { enabled: true, defaultMode: 'COMPLIANCE', defaultDays: 2 },
    });
    expect(verdict).toEqual({ ok: true });
  });

  // ExpiredObjectDeleteMarker is intentionally not required — see safety.ts
  // file header. B2's native lifecycle handles delete-marker cleanup
  // implicitly via daysFromHidingToDeleting, and B2's S3-compat surface
  // never sets the field. Requiring it would refuse to start against a
  // correctly-configured B2 bucket. This test pins the relaxed contract:
  // a rule that has NoncurrentVersionExpiration but no Expiration block at
  // all is the canonical B2 shape and must pass.
  it('passes when ExpiredObjectDeleteMarker is absent (B2 native shape)', () => {
    const verdict = evaluateBucketSafety(withRule({ expireDeleteMarker: false }));
    expect(verdict).toEqual({ ok: true });
  });
});

// Regression tests for operator diagnostics, beyond what AC-236 asks.
describe('evaluateBucketSafety — operator diagnostics', () => {
  // Defensive name-based check — surfaces the B2 portal moniker in the
  // failure message even when the structural shape has already been
  // rejected. Useful for operators reading logs.
  it('fails when the rule ID matches the B2 deny-listed moniker daysFromUploadingToHiding', () => {
    const verdict = evaluateBucketSafety(withRule({ id: 'daysFromUploadingToHiding-something' }));
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.failures.join(' ')).toMatch(/daysFromUploadingToHiding/);
  });
});

describe('AC-236: evaluateBucketSafety — versioning failures', () => {
  it('fails when versioning is not Enabled', () => {
    const verdict = evaluateBucketSafety({ ...CANONICAL_CONFIG, versioningEnabled: false });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.failures.join(' ')).toMatch(/versioning is not Enabled/i);
  });
});

describe('AC-236: evaluateBucketSafety — object-lock failures', () => {
  it('fails when Object Lock is not enabled', () => {
    const verdict = evaluateBucketSafety({
      ...CANONICAL_CONFIG,
      objectLock: { enabled: false },
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.failures.join(' ')).toMatch(/Object Lock is not Enabled/i);
  });

  it('fails when default retention mode is GOVERNANCE (bypassable)', () => {
    const verdict = evaluateBucketSafety({
      ...CANONICAL_CONFIG,
      objectLock: { enabled: true, defaultMode: 'GOVERNANCE', defaultDays: 1 },
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.failures.join(' ')).toMatch(/expected COMPLIANCE/);
  });

  it('fails when default retention days is unset or zero', () => {
    for (const days of [undefined, 0]) {
      const verdict = evaluateBucketSafety({
        ...CANONICAL_CONFIG,
        objectLock: { enabled: true, defaultMode: 'COMPLIANCE', defaultDays: days },
      });
      expect(verdict.ok).toBe(false);
      if (!verdict.ok) expect(verdict.failures.join(' ')).toMatch(/positive integer/);
    }
  });
});

describe('AC-236: evaluateBucketSafety — lifecycle failures', () => {
  it('fails when no lifecycle rule is configured', () => {
    const verdict = evaluateBucketSafety({ ...CANONICAL_CONFIG, lifecycleRules: [] });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.failures.join(' ')).toMatch(/no lifecycle rule/);
  });

  it('fails when more than one lifecycle rule is configured', () => {
    const verdict = evaluateBucketSafety({
      ...CANONICAL_CONFIG,
      lifecycleRules: [CANONICAL_RULE, { ...CANONICAL_RULE, id: 'extra' }],
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.failures.join(' ')).toMatch(/2 lifecycle rules/);
  });

  it('fails when the rule is Disabled', () => {
    const verdict = evaluateBucketSafety(withRule({ status: 'Disabled' }));
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.failures.join(' ')).toMatch(/expected Enabled/);
  });

  it('fails when the rule has a prefix filter', () => {
    const verdict = evaluateBucketSafety(withRule({ prefix: 'photos/' }));
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.failures.join(' ')).toMatch(/prefix filter/);
  });

  it('fails when the rule has a tag filter', () => {
    const verdict = evaluateBucketSafety(withRule({ hasTagFilter: true }));
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.failures.join(' ')).toMatch(/tag filter/);
  });

  it('fails when NoncurrentDays is missing or zero', () => {
    for (const noncurrent of [undefined, 0]) {
      const verdict = evaluateBucketSafety(withRule({ noncurrentDays: noncurrent }));
      expect(verdict.ok).toBe(false);
      if (!verdict.ok) expect(verdict.failures.join(' ')).toMatch(/NoncurrentVersionExpiration/);
    }
  });

  // Itemized deny list — one case per disallowed action so a regression
  // that softens the message or drops the check trips the specific row.
  it('fails when Expiration.Days > 0 (auto-hides live data — equivalent to B2 daysFromUploadingToHiding)', () => {
    const verdict = evaluateBucketSafety(withRule({ hasExpirationDays: true }));
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.failures.join(' ')).toMatch(/Expiration\.Days/);
  });

  it('fails when Expiration.Date is set (calendar-based auto-hide — same data-loss class)', () => {
    const verdict = evaluateBucketSafety(withRule({ hasExpirationDate: true }));
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.failures.join(' ')).toMatch(/Expiration\.Date/);
  });

  it('fails when the rule has Transitions[]', () => {
    const verdict = evaluateBucketSafety(withRule({ hasTransitions: true }));
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.failures.join(' ')).toMatch(/Transitions/);
  });

  it('fails when the rule has NoncurrentVersionTransitions[]', () => {
    const verdict = evaluateBucketSafety(withRule({ hasNoncurrentTransitions: true }));
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.failures.join(' ')).toMatch(/NoncurrentVersionTransitions/);
  });

  it('fails when the rule has AbortIncompleteMultipartUpload set', () => {
    const verdict = evaluateBucketSafety(withRule({ hasAbortMpu: true }));
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.failures.join(' ')).toMatch(/AbortIncompleteMultipartUpload/);
  });

  // Mixed semantics: a rule that expires both current AND noncurrent
  // versions is ambiguous — ADR-0022 splits the two into separate
  // concerns (current = "never auto-hide", noncurrent = "reap after L
  // days"). Single rule combining both is a defensive reject.
  it('fails when a rule has BOTH Expiration.Days AND NoncurrentVersionExpiration (mixed semantics)', () => {
    const verdict = evaluateBucketSafety(withRule({ hasExpirationDays: true, noncurrentDays: 2 }));
    expect(verdict.ok).toBe(false);
    if (!verdict.ok)
      expect(verdict.failures.join(' ')).toMatch(/mixes Expiration.*NoncurrentVersionExpiration/);
  });
});

describe('AC-236: evaluateBucketSafety — R > L is a hard failure', () => {
  it('fails when R > L (lifecycle reap is blocked by Object Lock for R-L days)', () => {
    const verdict = evaluateBucketSafety({
      ...CANONICAL_CONFIG,
      objectLock: { enabled: true, defaultMode: 'COMPLIANCE', defaultDays: 3 },
      lifecycleRules: [{ ...CANONICAL_RULE, noncurrentDays: 2 }],
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.failures.join(' ')).toMatch(/R \(3d.*\) > L \(2d/);
  });
});

describe('evaluateBucketSafety — multiple offences aggregate', () => {
  it('reports every failure in one verdict (no fail-fast on first offence)', () => {
    const verdict = evaluateBucketSafety({
      versioningEnabled: false,
      objectLock: { enabled: false },
      lifecycleRules: [],
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.failures.length).toBeGreaterThanOrEqual(3);
      expect(verdict.failures.join(' ')).toMatch(/versioning/);
      expect(verdict.failures.join(' ')).toMatch(/Object Lock/);
      expect(verdict.failures.join(' ')).toMatch(/no lifecycle rule/);
    }
  });
});

// ---------------------------------------------------------------------
// assertStorageBucketSafe — orchestration. Stub the reader, capture
// warnings, expect throw on failure.
//
// `makeReader` defaults the capability probe to AccessDenied (the
// healthy case) so existing shape-focused tests don't have to repeat
// it. Tests that exercise the capability probe specifically pass a
// custom result.
// ---------------------------------------------------------------------

describe('assertStorageBucketSafe — orchestration', () => {
  function makeReader(
    config: BucketSafetyConfig,
    probe: CapabilityProbeResult = { kind: 'access-denied' },
  ) {
    return {
      getBucketSafetyConfig: () => Promise.resolve(config),
      probeDeleteVersionCapability: () => Promise.resolve(probe),
    };
  }

  it('AC-236: a failing bucket shape refuses to start (R > L)', async () => {
    await expect(
      assertStorageBucketSafe(
        makeReader({
          ...CANONICAL_CONFIG,
          objectLock: { enabled: true, defaultMode: 'COMPLIANCE', defaultDays: 7 },
        }),
      ),
    ).rejects.toThrow(/Refusing to start.*R \(7d.*\) > L \(2d/s);
  });

  it('throws an aggregated error on a failing config, listing every offence', async () => {
    await expect(
      assertStorageBucketSafe(
        makeReader({
          versioningEnabled: false,
          objectLock: { enabled: false },
          lifecycleRules: [],
        }),
      ),
    ).rejects.toThrow(/Refusing to start.*versioning.*Object Lock.*lifecycle/s);
  });

  // -------------------------------------------------------------------
  // Capability self-test — load-bearing because it's the *primary*
  // defense per ADR-0022. Each branch below is a fail-closed assertion:
  // only AccessDenied passes; everything else trips a boot failure.
  // -------------------------------------------------------------------

  describe('capability self-test', () => {
    it('passes when the probe returns access-denied (capability split intact)', async () => {
      // Healthy case — the credential cannot destroy versions, both
      // bucket-shape and capability are clean. No throw.
      await assertStorageBucketSafe(makeReader(CANONICAL_CONFIG, { kind: 'access-denied' }));
    });

    // AC-426: the hidden reaper's TTL is L, as the probe read it.
    it('reports the Papierkorb window L of a safe bucket', async () => {
      // L = 7, not the canonical 2, so a hard-coded value fails.
      await expect(
        assertStorageBucketSafe(makeReader(withRule({ noncurrentDays: 7 }))),
      ).resolves.toEqual({ papierkorbWindowDays: 7 });
    });

    it('AC-237: fails boot when the probe returns unexpected-success (credential CAN destroy versions)', async () => {
      // Catastrophic case — the credential has destroy capability.
      // This is the dev/prod drift the probe was added to catch
      // (e.g., re-issuing the app key with `deleteFiles` by mistake,
      // or running with emulator root credentials). Failure message must
      // name the capability and point at the runbook.
      await expect(
        assertStorageBucketSafe(makeReader(CANONICAL_CONFIG, { kind: 'unexpected-success' })),
      ).rejects.toThrow(/capability self-test FAILED.*CAN destroy versions/s);
    });

    it('AC-237: fails boot on any non-AccessDenied error (probe is fail-closed)', async () => {
      // Provider returned NoSuchVersion, NoSuchKey, InvalidArgument,
      // a network error — any of those mean the response leaks no
      // perms info. The probe refuses to serve under that ambiguity.
      await expect(
        assertStorageBucketSafe(
          makeReader(CANONICAL_CONFIG, {
            kind: 'unexpected-error',
            errorName: 'NoSuchVersion',
            message: 'The specified version does not exist',
          }),
        ),
      ).rejects.toThrow(/capability self-test ambiguous.*NoSuchVersion/s);
    });

    it('aggregates a shape failure AND a capability failure into one error', async () => {
      // Both layers can be wrong simultaneously — operator should see
      // every defect at once instead of fix-and-redeploy iteration.
      await expect(
        assertStorageBucketSafe(
          makeReader(
            { ...CANONICAL_CONFIG, versioningEnabled: false },
            { kind: 'unexpected-success' },
          ),
        ),
      ).rejects.toThrow(/Refusing to start.*versioning.*capability self-test FAILED/s);
    });
  });
});

// ---------------------------------------------------------------------
// Integration — real emulator surface, against the canonical bucket
// init-storage.sh produces. Confirms the IO path matches the validator's
// expected shape.
// ---------------------------------------------------------------------

describe('assertStorageBucketSafe — integration with the dev emulator bucket', () => {
  function makeClient() {
    return createStorageClientFromEnv(getEnv());
  }

  it('the canonical dev emulator bucket + restricted user satisfy the full probe', async () => {
    // End-to-end exercise of the boot path against the real dev emulator.
    // `docker/init-storage.sh` settles the bucket to the shape the
    // runbook pins (Object Lock COMPLIANCE / R=1, lifecycle
    // NoncurrentDays=L=2, ExpiredObjectDeleteMarker=true) AND
    // provisions a capability-restricted emulator user with a bucket-scoped
    // policy that allows write/read/list/hide but denies
    // `s3:DeleteObjectVersion` — mirroring the prod B2 app key. With
    // that pair in place `assertStorageBucketSafe(client, …)` must pass:
    // the shape probe is clean, and the capability self-test resolves to
    // `access-denied` because the running credential cannot destroy
    // versions. Failure here is one of:
    //   - bucket shape drifted (init script didn't run, or a previous
    //     run left it half-configured),
    //   - the app credentials in `STORAGE_ACCESS_KEY` / `STORAGE_SECRET_KEY`
    //     are still root creds (regression to the pre-task state),
    //   - the IAM policy was attached but doesn't actually deny
    //     DeleteObjectVersion (provider drift).
    // Each surfaces a distinct message via the aggregated error.
    const client = makeClient();
    await assertStorageBucketSafe(client);
  });
});

// The probe is answered by the provider; only AccessDenied proves the
// credential cannot destroy versions.
describe('AC-237: the capability probe reads only AccessDenied as proof', () => {
  const probe = () => createStorageClientFromEnv(getEnv()).probeDeleteVersionCapability();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reads a 2xx answer as unexpected-success', async () => {
    vi.spyOn(S3Client.prototype, 'send').mockResolvedValueOnce({} as never);
    await expect(probe()).resolves.toEqual({ kind: 'unexpected-success' });
  });

  it.each(['NoSuchVersion', 'TimeoutError'])(
    'reads a %s error as unexpected-error',
    async (name) => {
      vi.spyOn(S3Client.prototype, 'send').mockRejectedValueOnce(
        Object.assign(new Error('provider answer'), { name }),
      );
      await expect(probe()).resolves.toMatchObject({ kind: 'unexpected-error', errorName: name });
    },
  );
});

// The validator sees only what the client maps from the provider's answers;
// an unsafe bucket must not read as the canonical shape (#1233).
describe('AC-236: an unsafe bucket config read from the provider fails the validator', () => {
  const RULE: LifecycleRule = {
    ID: 'reap-hidden-versions',
    Status: 'Enabled',
    Filter: { Prefix: '' },
    NoncurrentVersionExpiration: { NoncurrentDays: 2 },
  };

  /** A healthy bucket, except for what `answer` changes. */
  function provider(answer: {
    versioning?: BucketVersioningStatus;
    lockMode?: ObjectLockRetentionMode;
    lockMissing?: boolean;
    rules?: LifecycleRule[];
  }) {
    vi.spyOn(S3Client.prototype, 'send').mockImplementation(async (command: unknown) => {
      if (command instanceof GetBucketVersioningCommand) {
        return { Status: answer.versioning ?? 'Enabled' };
      }
      if (command instanceof GetObjectLockConfigurationCommand) {
        if (answer.lockMissing) {
          throw Object.assign(new Error('provider answer'), {
            name: 'ObjectLockConfigurationNotFoundError',
          });
        }
        return {
          ObjectLockConfiguration: {
            ObjectLockEnabled: 'Enabled',
            Rule: { DefaultRetention: { Mode: answer.lockMode ?? 'COMPLIANCE', Days: 1 } },
          },
        };
      }
      if (command instanceof GetBucketLifecycleConfigurationCommand) {
        return { Rules: answer.rules ?? [RULE] };
      }
      throw new Error(`unexpected command ${String(command)}`);
    });
  }

  async function failures(): Promise<string[]> {
    const config = await createStorageClientFromEnv(getEnv()).getBucketSafetyConfig();
    const verdict = evaluateBucketSafety(config);
    return verdict.ok ? [] : verdict.failures;
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each<[string, LifecycleRule]>([
    ['Filter.Prefix', { ...RULE, Filter: { Prefix: 'photos/' } }],
    [
      'Filter.And.Prefix',
      { ...RULE, Filter: { And: { Prefix: 'photos/', ObjectSizeGreaterThan: 0 } } },
    ],
    ['the legacy Prefix', { ...RULE, Filter: undefined, Prefix: 'photos/' }],
  ])('a rule scoped by %s is not bucket-wide', async (_shape, rule) => {
    provider({ rules: [rule] });
    expect(await failures()).toContainEqual(expect.stringContaining('prefix filter "photos/"'));
  });

  it.each<[string, LifecycleRule]>([
    ['Filter.Tag', { ...RULE, Filter: { Tag: { Key: 'kind', Value: 'photo' } } }],
    [
      'Filter.And.Tags',
      {
        ...RULE,
        Filter: { And: { Tags: [{ Key: 'kind', Value: 'photo' }], ObjectSizeGreaterThan: 0 } },
      },
    ],
  ])('a rule scoped by %s is not bucket-wide', async (_shape, rule) => {
    provider({ rules: [rule] });
    expect(await failures()).toContainEqual(expect.stringContaining('tag filter'));
  });

  // One row per action that would delete or move live data, plus a rule
  // that does not run.
  it.each<[string, Partial<LifecycleRule>, string]>([
    ['Status Disabled', { Status: 'Disabled' }, 'Disabled'],
    ['Expiration.Days', { Expiration: { Days: 30 } }, 'Expiration.Days'],
    ['Expiration.Date', { Expiration: { Date: new Date('2030-01-01') } }, 'Expiration.Date'],
    ['Transitions', { Transitions: [{ Days: 30, StorageClass: 'GLACIER' }] }, 'has Transitions'],
    [
      'NoncurrentVersionTransitions',
      { NoncurrentVersionTransitions: [{ NoncurrentDays: 1, StorageClass: 'GLACIER' }] },
      'NoncurrentVersionTransitions',
    ],
    [
      'AbortIncompleteMultipartUpload',
      { AbortIncompleteMultipartUpload: { DaysAfterInitiation: 7 } },
      'AbortIncompleteMultipartUpload',
    ],
  ])('a rule with %s is not the expected one', async (_shape, patch, failure) => {
    provider({ rules: [{ ...RULE, ...patch }] });
    expect(await failures()).toContainEqual(expect.stringContaining(failure));
  });

  it('suspended versioning reads as off', async () => {
    provider({ versioning: 'Suspended' });
    expect(await failures()).toEqual([expect.stringContaining('versioning is not Enabled')]);
  });

  it('a Governance lock does not read as Compliance', async () => {
    provider({ lockMode: 'GOVERNANCE' });
    expect(await failures()).toEqual([expect.stringContaining('expected COMPLIANCE')]);
  });

  it('a second rule is not dropped', async () => {
    provider({ rules: [RULE, { ...RULE, ID: 'second' }] });
    expect(await failures()).toContainEqual(expect.stringContaining('2 lifecycle rules'));
  });

  it('a missing lock configuration reads as no lock', async () => {
    provider({ lockMissing: true });
    expect(await failures()).toContainEqual(expect.stringContaining('Object Lock is not Enabled'));
  });
});
