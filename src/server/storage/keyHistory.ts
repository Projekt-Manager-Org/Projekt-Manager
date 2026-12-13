/**
 * One key's version history on the versioned bucket (ADR-0022): its data
 * versions and its delete markers ("hides"). The boot reconcile reads it to
 * tell content that is hidden and still restorable from content that is
 * gone (AC-802).
 */
import { ListObjectVersionsCommand } from '@aws-sdk/client-s3';

import { createS3Client, type StorageConfig } from './client.js';

export interface KeyHistory {
  versions: Array<{ versionId: string; lastModified: Date }>;
  /** Times the key was hidden. */
  hides: Date[];
}

export interface KeyHistoryLister {
  list(key: string): Promise<KeyHistory>;
  close(): void;
}

export function createKeyHistoryLister(config: StorageConfig): KeyHistoryLister {
  const s3 = createS3Client(config);
  const keyPrefix = config.keyPrefix ?? '';

  return {
    async list(key) {
      const wireKey = keyPrefix + key;
      const history: KeyHistory = { versions: [], hides: [] };
      let keyMarker: string | undefined;
      let versionIdMarker: string | undefined;
      do {
        const page = await s3.send(
          new ListObjectVersionsCommand({
            Bucket: config.bucket,
            // A prefix, so other keys starting with this one are filtered below.
            Prefix: wireKey,
            KeyMarker: keyMarker,
            VersionIdMarker: versionIdMarker,
          }),
        );
        for (const v of page.Versions ?? []) {
          if (v.Key !== wireKey || !v.VersionId || !v.LastModified) continue;
          history.versions.push({ versionId: v.VersionId, lastModified: v.LastModified });
        }
        for (const m of page.DeleteMarkers ?? []) {
          if (m.Key !== wireKey || !m.LastModified) continue;
          history.hides.push(m.LastModified);
        }
        keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined;
        versionIdMarker = page.IsTruncated ? page.NextVersionIdMarker : undefined;
      } while (keyMarker);
      return history;
    },
    close: () => s3.destroy(),
  };
}

/**
 * When `versionId` went noncurrent: the first hide or newer version written
 * after it. The lifecycle reaps it `L` days from then, whatever happens to
 * the key afterwards. Null when that version is gone (nothing left to
 * restore) or nothing has superseded it.
 */
export function hiddenSince(history: KeyHistory, versionId: string): Date | null {
  const own = history.versions.find((v) => v.versionId === versionId);
  if (!own) return null;
  const supersededAt = [
    ...history.hides.filter((t) => t >= own.lastModified),
    ...history.versions
      .filter((v) => v.versionId !== versionId && v.lastModified > own.lastModified)
      .map((v) => v.lastModified),
  ];
  if (supersededAt.length === 0) return null;
  return new Date(Math.min(...supersededAt.map((t) => t.getTime())));
}
