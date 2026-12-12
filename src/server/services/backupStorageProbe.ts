/**
 * Startup probe for `backup-runner schedule`: a stale credential, bucket
 * typo, dead endpoint or unsafe bucket fails the deploy as a restart
 * loop, not a missed tick hours later.
 *
 * 1. Reachability — a one-key listing, not `HeadBucket`: B2 maps that to
 *    `b2_list_buckets`, which a bucket-scoped key cannot call. It runs
 *    first because the capability probe alone cannot catch a bucket typo:
 *    a bucket-scoped key is denied on any other bucket.
 * 2. The bucket's default Compliance lock (AC-800) — the protection a
 *    stored backup actually relies on: without it, the key can hide every
 *    dump and lifecycle deletes them a day later.
 * 3. The capability self-test the app runs on its own key (ADR-0022): a
 *    key that can destroy versions could erase every backup (AC-799).
 *
 * 2 and 3 aggregate, so one restart shows every defect.
 */

import {
  GetObjectLockConfigurationCommand,
  ListObjectsV2Command,
  type S3Client,
} from '@aws-sdk/client-s3';
import { probeDeleteVersionCapability } from '../storage/client.js';
import { CAPABILITY_PROBE_KEY, capabilityProbeFailure } from '../storage/safety.js';
import { buildClient, DAILY_PREFIX, type BackupStorageConfig } from './backupStorage.js';

export async function probeBackupStorage(config: BackupStorageConfig): Promise<void> {
  const client = buildClient(config);
  try {
    try {
      await client.send(
        new ListObjectsV2Command({ Bucket: config.bucket, Prefix: DAILY_PREFIX, MaxKeys: 1 }),
      );
    } catch (err) {
      throw new Error(`backup storage unreachable: ${describeS3Error(err)}`, { cause: err });
    }
    const failures = [
      await lockFailure(client, config.bucket),
      capabilityProbeFailure(
        await probeDeleteVersionCapability(client, config.bucket, CAPABILITY_PROBE_KEY),
      ),
    ].filter((f): f is string => f !== undefined);
    if (failures.length > 0) {
      throw new Error(
        `Refusing to start: backup storage is unsafe.\n${failures
          .map((f) => `  - ${f}`)
          .join('\n')}\nSee docs/ops/backup/setup.md.`,
      );
    }
  } finally {
    client.destroy();
  }
}

/** A failure line unless the bucket's default retention is Compliance, ≥ 1 day. */
async function lockFailure(client: S3Client, bucket: string): Promise<string | undefined> {
  try {
    const rule = (await client.send(new GetObjectLockConfigurationCommand({ Bucket: bucket })))
      .ObjectLockConfiguration?.Rule?.DefaultRetention;
    const lasts = (rule?.Days ?? 0) >= 1 || (rule?.Years ?? 0) >= 1;
    if (rule?.Mode === 'COMPLIANCE' && lasts) return undefined;
    const span =
      rule?.Years === undefined ? `${String(rule?.Days ?? 0)} days` : `${String(rule.Years)} years`;
    return `default retention is ${rule?.Mode ?? 'unset'} for ${span} — expected Compliance, at least 1 day.`;
  } catch (err) {
    // ObjectLockConfigurationNotFoundError: created without File Lock.
    return `default retention unreadable: ${describeS3Error(err)}`;
  }
}

/** Name, message and HTTP status — 403 vs 404 vs 5xx at a glance. Never a secret. */
function describeS3Error(err: unknown): string {
  const e = err as { name?: string; message?: string; $metadata?: { httpStatusCode?: number } };
  const message = typeof e.message === 'string' ? e.message : String(err);
  const status = e.$metadata?.httpStatusCode ?? 'unknown';
  return `${e.name ?? 'Error'}: ${message} (http=${String(status)})`;
}
