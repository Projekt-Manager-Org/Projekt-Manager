/**
 * Off-site store adapter for Layer 2 backups: a B2 bucket in production,
 * the storage emulator in dev and CI (ADR-0020). Plain S3 API through
 * `@aws-sdk/client-s3`, the SDK `storage/client.ts` already uses.
 *
 * Architecture layering (ARCHITECTURE.md § Architecture Overview):
 *   - This module is the wire-level adapter. It exposes ONLY the
 *     methods the backup service consumes (upload, putStatusMirror,
 *     downloadLatestDumpAndManifest). Higher-level orchestration
 *     (encrypt, manifest comparison) lives in `services/backup.ts`
 *     and `services/backup-drill.ts`.
 *   - No log statements carry the secret access key. The access key
 *     ID is fine to surface in error diagnostics; the secret never is.
 *
 * Key conventions (ADR-0020 §Decision):
 *   daily/<iso>.dump.age
 *   daily/<iso>.manifest.json.age
 *   status/latest.json
 */

import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import type { BackupUploader } from './backup.js';
import { assertFreeSpace } from './freeSpace.js';

export interface BackupStorageConfig {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
}

/**
 * Download surface the drill service consumes. Separated from the
 * upload surface so the CLI can wire only what each subcommand needs
 * (run → uploader; drill → downloader).
 */
export interface BackupDownloader {
  /** The timestamp stem of every `daily/<stem>.dump.age`, unordered; other keys skipped. */
  listStems(): Promise<string[]>;
  /**
   * Downloads the most recent `daily/*.dump.age` + its sidecar manifest into
   * `dir`. Returns their paths alongside the `key` stem (ISO timestamp stripped of suffix), or
   * throws with a typed cue if there is no prior artifact.
   */
  downloadLatestDumpAndManifest(dir: string): Promise<DownloadedArtifact>;
  /** The dump + manifest pair of one stem, as `listStems` names it. */
  downloadDumpAndManifest(stem: string, dir: string): Promise<DownloadedArtifact>;
}

export interface DownloadedArtifact {
  /** Path of the downloaded file, named like the object. */
  dump: string;
  manifest: string;
  key: string;
}

const STATUS_MIRROR_KEY = 'status/latest.json';
export const DAILY_PREFIX = 'daily/';
const DUMP_SUFFIX = '.dump.age';
/**
 * A backup timestamp as `runBackup` names its objects. Anything else
 * under `daily/` is not a backup: it never becomes "latest", and an
 * operator-named `--ts` must match it, since it becomes an object key and
 * a file name.
 */
export const BACKUP_STEM_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const MANIFEST_SUFFIX = '.manifest.json.age';

/**
 * Build a backup uploader. Construct once at startup and reuse across
 * calls — the underlying S3 client pools HTTP connections.
 */
export function createBackupUploader(config: BackupStorageConfig): BackupUploader {
  const client = buildClient(config);
  const bucket = config.bucket;

  return {
    async upload(key: string, file: string, contentType: string): Promise<void> {
      const { size } = await stat(file);
      // Object Lock requires a checksum of the content.
      const hash = createHash('md5');
      for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
      const contentMd5 = hash.digest('base64');

      // The SDK repeats a failed request only while its body is in memory. A
      // stream is used up by the attempt: each one gets a new one.
      for (let attempt = 1; ; attempt += 1) {
        const body = createReadStream(file);
        try {
          await client.send(
            new PutObjectCommand({
              Bucket: bucket,
              Key: key,
              Body: body,
              ContentLength: size,
              ContentMD5: contentMd5,
              ContentType: contentType,
            }),
          );
          return;
        } catch (err) {
          if (attempt === UPLOAD_ATTEMPTS) throw err;
        } finally {
          body.destroy();
        }
        await new Promise((resolve) => setTimeout(resolve, UPLOAD_RETRY_DELAY_MS * attempt));
      }
    },

    async putStatusMirror(status: unknown): Promise<void> {
      // Serialize here so the caller can remain agnostic to the wire
      // format. The status mirror is unencrypted by design (ADR-0020):
      // it exists so operators can read freshness even without age
      // identity material. The object carries no PII — only the
      // data-model.md §5.9 badge fields, with the error fields cut to their
      // stage cue by `toMirror` — so plaintext is correct.
      const body = Buffer.from(JSON.stringify(status), 'utf-8');
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: STATUS_MIRROR_KEY,
          Body: body,
          ContentType: 'application/json',
        }),
      );
    },
  };
}

/**
 * Build a downloader for the drill path. Lists objects under `daily/`,
 * picks the lexically-latest matching key (ISO 8601 sorts chronological-
 * ly), and fetches both the dump and the sidecar manifest.
 */
export function createBackupDownloader(config: BackupStorageConfig): BackupDownloader {
  const client = buildClient(config);
  const bucket = config.bucket;

  const listStems = async (): Promise<string[]> =>
    (await listDailyKeys(client, bucket))
      .filter((key) => key.endsWith(DUMP_SUFFIX))
      .map((key) => key.slice(DAILY_PREFIX.length, key.length - DUMP_SUFFIX.length))
      .filter((stem) => BACKUP_STEM_RE.test(stem));

  const downloadDumpAndManifest = async (
    stem: string,
    dir: string,
  ): Promise<DownloadedArtifact> => {
    const download = async (name: string): Promise<string> => {
      const file = path.join(dir, name);
      await downloadToFile(client, bucket, `${DAILY_PREFIX}${name}`, file);
      return file;
    };
    // One after the other: a failed download leaves none still writing.
    const manifest = await download(`${stem}${MANIFEST_SUFFIX}`);
    const dump = await download(`${stem}${DUMP_SUFFIX}`);
    return { dump, manifest, key: stem };
  };

  return {
    listStems,
    downloadDumpAndManifest,
    async downloadLatestDumpAndManifest(dir: string): Promise<DownloadedArtifact> {
      // Stems are ISO 8601 UTC timestamps: lexical order is time order.
      const latest = (await listStems()).sort().at(-1);
      if (latest === undefined) {
        throw new Error('no backup artifacts found under daily/ prefix');
      }
      return downloadDumpAndManifest(latest, dir);
    },
  };
}

// ---------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------

/**
 * Wall-clock bound for a single storage request (AC-345).
 *
 * The SDK's default is no bound at all: `@smithy/node-http-handler`
 * ships `requestTimeout`, `connectionTimeout` and `socketTimeout` all
 * at `0`. A black-holed connection to the store therefore parks the tick
 * exactly as a hung `pg_dump` would — and croner's `protect: true` then
 * suppresses every later run, with the freshness badge still green on
 * its last success. The store is the run's only off-host dependency, so it is
 * the likeliest thing here to hang.
 *
 * `throwOnRequestTimeout` is not optional garnish: without it the
 * handler only logs a warning at the bound and keeps waiting.
 *
 * `requestTimeout` ends once the response has begun; `socketTimeout`, the
 * same length without any traffic, covers a body that then stalls.
 *
 * Covers sending the whole body: the dump of 100,000 photos (about 370 MB)
 * needs 10 Mbit/s upstream. Three attempts, by the SDK or by `upload`, put
 * the worst case per object at 15 minutes; a run touches three objects and
 * the next one starts an hour later.
 */
const REQUEST_TIMEOUT_MS = 5 * 60_000;

/** As many as the SDK makes for a body in memory. */
const UPLOAD_ATTEMPTS = 3;
const UPLOAD_RETRY_DELAY_MS = 1_000;

/** Bound on establishing the TCP+TLS connection, before any request. */
const CONNECTION_TIMEOUT_MS = 10_000;

const REQUEST_HANDLER = {
  requestTimeout: REQUEST_TIMEOUT_MS,
  connectionTimeout: CONNECTION_TIMEOUT_MS,
  socketTimeout: REQUEST_TIMEOUT_MS,
  throwOnRequestTimeout: true,
} as const;

/**
 * Exported so the bound is asserted without a network round trip — same
 * reason `pgDumpArgs` is extracted in `backup.ts`. Drop the
 * `requestHandler` here, or `throwOnRequestTimeout` from it, and every
 * other test stays green while the client silently stops bounding.
 */
export function buildClient(config: BackupStorageConfig): S3Client {
  return new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
    // Path-style, as `storage/client.ts`: MinIO needs it, B2 accepts it.
    forcePathStyle: true,
    requestHandler: REQUEST_HANDLER,
  });
}

/**
 * Every key under `daily/`, across all listing pages: a deployment that
 * keeps more than a thousand dumps exceeds the 1000-object default page size.
 */
async function listDailyKeys(client: S3Client, bucket: string): Promise<string[]> {
  const keys: string[] = [];
  let continuationToken: string | undefined;
  do {
    const response = await client.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: DAILY_PREFIX,
        ContinuationToken: continuationToken,
      }),
    );
    for (const obj of response.Contents ?? []) {
      if (typeof obj.Key === 'string') keys.push(obj.Key);
    }
    continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined;
  } while (continuationToken);
  return keys;
}

async function downloadToFile(
  client: S3Client,
  bucket: string,
  key: string,
  file: string,
): Promise<void> {
  const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const body = response.Body;
  if (!body) {
    throw new Error(`empty body for ${key}`);
  }
  // In Node the SDK's body is a Readable.
  const stream = body as Readable;
  try {
    await assertFreeSpace(path.dirname(file), response.ContentLength ?? 0);
  } catch (err) {
    stream.destroy();
    throw err;
  }
  await pipeline(stream, createWriteStream(file));
}
