/**
 * Read or write an object straight in object storage — the observable
 * surface of AC-439 ("self-describing objects"): its user metadata and
 * its body. Goes through raw S3 commands rather than the app's storage
 * client so neither the assertion nor a seeded fixture depends on the
 * code under test. Config comes
 * from the one env mapping, so requests land on the same
 * `STORAGE_KEY_PREFIX` namespace the app writes to (#481).
 */

import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { expect } from 'vitest';
import { getEnv } from '../server/config/env.js';
import { storageConfigFromEnv } from '../server/storage/fromEnv.js';

/** Wire names of the metadata keys (`x-amz-meta-<name>`). */
export const META_WRAPPED_DEK = 'wrapped-dek';
export const META_WRAPPED_DEK_VERSION = 'wrapped-dek-version';
export const META_INVOICE_NUMBER = 'invoice-number';

async function withRawClient<T>(
  logicalKey: string,
  run: (s3: S3Client, bucket: string, key: string) => Promise<T>,
): Promise<T> {
  const config = storageConfigFromEnv(getEnv());
  const s3 = new S3Client({
    endpoint: config.endpoint,
    region: config.region ?? 'us-east-1',
    credentials: { accessKeyId: config.accessKey, secretAccessKey: config.secretKey },
    forcePathStyle: true,
  });
  try {
    return await run(s3, config.bucket, (config.keyPrefix ?? '') + logicalKey);
  } finally {
    s3.destroy();
  }
}

export function headObjectMetadata(
  logicalKey: string,
  versionId?: string,
): Promise<Record<string, string>> {
  return withRawClient(logicalKey, async (s3, Bucket, Key) => {
    const res = await s3.send(
      new HeadObjectCommand({ Bucket, Key, ...(versionId ? { VersionId: versionId } : {}) }),
    );
    return res.Metadata ?? {};
  });
}

export function readObjectBody(logicalKey: string, versionId?: string): Promise<Buffer> {
  return withRawClient(logicalKey, async (s3, Bucket, Key) => {
    const res = await s3.send(
      new GetObjectCommand({ Bucket, Key, ...(versionId ? { VersionId: versionId } : {}) }),
    );
    if (!res.Body) throw new Error(`object ${logicalKey} has no body`);
    return Buffer.from(await res.Body.transformToByteArray());
  });
}

/** Write `body` with exactly `metadata`; returns the new version id. */
export function putRawObject(
  logicalKey: string,
  body: Buffer,
  metadata: Record<string, string>,
): Promise<string> {
  return withRawClient(logicalKey, async (s3, Bucket, Key) => {
    const res = await s3.send(
      new PutObjectCommand({
        Bucket,
        Key,
        Body: body,
        ContentType: 'application/octet-stream',
        Metadata: metadata,
      }),
    );
    if (!res.VersionId) throw new Error(`PUT ${logicalKey} returned no version id`);
    return res.VersionId;
  });
}

/**
 * The version-2 header for a row's base64 envelope (ADR-0024 § Self-
 * describing objects), built by hand so tests do not trust the builder:
 * u32 big-endian length, then the envelope.
 */
export function expectedHeader(wrappedDekBase64: string): Buffer {
  const envelope = Buffer.from(wrappedDekBase64, 'base64');
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(envelope.length, 0);
  return Buffer.concat([prefix, envelope]);
}

/**
 * Expect `key` to be a version-2 object: its body starts with the header
 * of `wrappedDek`, its metadata names version 2 and carries no envelope.
 * Returns the metadata for further assertions.
 */
export async function expectSelfDescribing(
  key: string,
  wrappedDek: string | null,
  versionId?: string,
): Promise<Record<string, string>> {
  if (!wrappedDek) throw new Error(`row for ${key} has no envelope`);
  const header = expectedHeader(wrappedDek);
  const body = await readObjectBody(key, versionId);
  expect(body.subarray(0, header.length).equals(header), key).toBe(true);
  const metadata = await headObjectMetadata(key, versionId);
  expect(metadata[META_WRAPPED_DEK_VERSION]).toBe('2');
  expect(metadata).not.toHaveProperty(META_WRAPPED_DEK);
  return metadata;
}
