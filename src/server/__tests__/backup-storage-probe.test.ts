/**
 * Layer 2 backup — the startup probe refuses an unsafe off-site store.
 *
 * Covers verification.md §15.22 AC-799 [crit] (a key that can destroy
 * versions) and AC-800 [crit] (a bucket without a default Compliance
 * lock). The provider's answers are stubbed; MinIO's real answer to a
 * root credential is exercised by CI's runtime smoke.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  S3Client,
  DeleteObjectCommand,
  GetObjectLockConfigurationCommand,
  ListObjectsV2Command,
  S3ServiceException,
  type DefaultRetention,
} from '@aws-sdk/client-s3';

import { probeBackupStorage } from '../services/backupStorageProbe.js';

const CONFIG = {
  endpoint: 'https://example.invalid',
  bucket: 'backups',
  accessKeyId: 'irrelevant',
  secretAccessKey: 'irrelevant',
  region: 'irrelevant',
};

const SAFE_LOCK: DefaultRetention = { Mode: 'COMPLIANCE', Days: 1 };

function providerError(name: string): S3ServiceException {
  return new S3ServiceException({ name, $fault: 'client', $metadata: {}, message: name });
}

const denied = () => Promise.reject(providerError('AccessDenied'));

/**
 * A reachable bucket. `lock` is its default retention, or a rejection;
 * `onDelete` its answer to a versioned delete.
 */
function stubProvider(
  lock: DefaultRetention | (() => Promise<never>),
  onDelete: () => Promise<unknown>,
): void {
  vi.spyOn(S3Client.prototype, 'send').mockImplementation(async (command: unknown) => {
    if (command instanceof ListObjectsV2Command) return { Contents: [] };
    if (command instanceof GetObjectLockConfigurationCommand) {
      if (typeof lock === 'function') return lock();
      return {
        ObjectLockConfiguration: { ObjectLockEnabled: 'Enabled', Rule: { DefaultRetention: lock } },
      };
    }
    if (command instanceof DeleteObjectCommand) return onDelete();
    throw new Error(`unexpected command ${String(command)}`);
  });
}

afterEach(() => vi.restoreAllMocks());

describe('AC-799: the backup refuses to start unless its credential provably cannot destroy versions', () => {
  it('starts when the provider denies the versioned delete', async () => {
    stubProvider(SAFE_LOCK, denied);
    await expect(probeBackupStorage(CONFIG)).resolves.toBeUndefined();
  });

  it('refuses when the versioned delete succeeds', async () => {
    stubProvider(SAFE_LOCK, () => Promise.resolve({}));
    await expect(probeBackupStorage(CONFIG)).rejects.toThrow(/Refusing to start/);
  });

  it('refuses when the provider answers anything but AccessDenied', async () => {
    stubProvider(SAFE_LOCK, () => Promise.reject(providerError('NoSuchVersion')));
    await expect(probeBackupStorage(CONFIG)).rejects.toThrow(/Refusing to start/);
  });
});

describe('AC-800: the backup refuses to start unless its bucket has a default Compliance lock of at least a day', () => {
  it.each<[string, DefaultRetention, RegExp]>([
    ['Governance', { Mode: 'GOVERNANCE', Days: 14 }, /GOVERNANCE for 14 days/],
    ['zero days', { Mode: 'COMPLIANCE', Days: 0 }, /COMPLIANCE for 0 days/],
    ['Governance in years', { Mode: 'GOVERNANCE', Years: 1 }, /GOVERNANCE for 1 years/],
    ['no default rule', {}, /unset for 0 days/],
  ])('refuses: %s', async (_label, lock, reason) => {
    stubProvider(lock, denied);
    await expect(probeBackupStorage(CONFIG)).rejects.toThrow(reason);
  });

  it('refuses when the bucket has no lock configuration', async () => {
    stubProvider(
      () => Promise.reject(providerError('ObjectLockConfigurationNotFoundError')),
      denied,
    );
    await expect(probeBackupStorage(CONFIG)).rejects.toThrow(/Refusing to start/);
  });

  it('starts on a lock counted in years', async () => {
    stubProvider({ Mode: 'COMPLIANCE', Years: 1 }, denied);
    await expect(probeBackupStorage(CONFIG)).resolves.toBeUndefined();
  });
});
