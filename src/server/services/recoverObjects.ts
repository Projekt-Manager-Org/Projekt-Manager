/**
 * Binary recovery tool (AC-441, AC-442, AC-443, AC-444; ADR-0024
 * § Self-describing objects).
 *
 * Decrypts every object version written at or after a cutoff using only
 * the binary `age` identity and each object's own body header (version 2)
 * or metadata (version 1) — no database.
 * It recovers what a Layer 2 restore orphans (AC-368) and is what the
 * monthly binary-key drill runs (AC-374). The CLI wrapper is
 * `scripts/binary-key/recover-objects.ts`.
 *
 * Versions are listed (`ListObjectVersions`), not current objects, so a
 * version behind a delete marker — e.g. one the bucket-orphan sweep hid
 * after the restore — is still recovered. Each version is decrypted fully
 * in memory and its AES-GCM tag verified before anything is written, so a
 * failed version leaves no partial or unauthenticated output.
 *
 * The files go to people without the app (#1611): an invoice is named by its
 * number, and each file has the ending of its type, read from its first bytes
 * — an object does not name its type.
 */

import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import {
  type AttachmentMime,
  isKnownWrappedDekVersion,
  splitFileName,
} from '../../domain/attachments.js';
import { decryptInPlace } from './invoice/payloadCrypto.js';
import { KeyEnvelopeService } from './KeyEnvelopeService.js';
import { createS3Client } from '../storage/client.js';
import { AGE_KEYGEN_BIN } from '../storage/binaryIdentity.js';
import { fromObjectMetadata } from '../storage/objectMetadata.js';
import { parseObjectBody } from '../../domain/objectBody.js';
import { isReservedKey } from '../storage/keyNamespaces.js';
import { formatErrorChain } from '../format-error-chain.js';

const execFileAsync = promisify(execFile);

export const INDEX_FILE = 'index.json';
/** Recovered plaintexts land under this subdirectory of `outDir`. */
const FILES_DIR = 'files';
/** Plaintext customer data: owner-only on the operator workstation. */
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
/** What a file of each stored type holds at an offset; latin1, one character per byte. */
const FILE_MARKS: Record<AttachmentMime, readonly [offset: number, mark: string]> = {
  'image/jpeg': [0, '\xff\xd8\xff'],
  'image/png': [0, '\x89PNG'],
  'image/webp': [8, 'WEBP'],
  'video/mp4': [4, 'ftyp'],
  'application/pdf': [0, '%PDF-'],
  // Any ZIP; of the stored types only this one is.
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': [0, 'PK\x03\x04'],
};
/** Reaches past the last mark. */
const FILE_START_LENGTH = 12;

export interface RecoverObjectsOptions {
  storage: {
    endpoint: string;
    bucket: string;
    accessKey: string;
    secretKey: string;
    region?: string;
    /** Per-process key namespace, as `StorageConfig.keyPrefix`. */
    keyPrefix?: string;
  };
  identityPath: string;
  since: Date;
  /** Restrict to this one logical key's versions (the drill). */
  key?: string;
  outDir: string;
  /** Called after each version. */
  onProgress?: (done: number, total: number) => void;
}

export interface RecoveryIndexEntry {
  key: string;
  versionId: string;
  /** ISO 8601 write time of the version. */
  lastModified: string;
  outcome: 'recovered' | 'failed';
  /** Plaintext path relative to `outDir`; only on `recovered`. */
  file?: string;
  invoiceNumber?: string;
  error?: string;
}

export interface RecoverObjectsResult {
  entries: RecoveryIndexEntry[];
  failedCount: number;
}

interface ListedVersion {
  key: string;
  versionId: string;
  lastModified: Date;
}

export async function recoverObjects(opts: RecoverObjectsOptions): Promise<RecoverObjectsResult> {
  const { storage } = opts;
  const keyPrefix = storage.keyPrefix ?? '';
  const s3 = createS3Client(storage);
  const outRoot = path.resolve(opts.outDir);
  let envelopes: KeyEnvelopeService | undefined;
  try {
    // `unwrap` ignores the recipient, but the service requires one; derive
    // it from the identity rather than asking the operator for it.
    const { stdout } = await execFileAsync(AGE_KEYGEN_BIN, ['-y', opts.identityPath]);
    envelopes = new KeyEnvelopeService({
      recipient: stdout.trim(),
      identityPath: opts.identityPath,
    });
    const versions = await listVersions(s3, storage.bucket, keyPrefix, opts);
    const entries: RecoveryIndexEntry[] = [];
    const taken = new Set<string>();
    for (const version of versions) {
      entries.push(
        await recoverVersion(s3, envelopes, storage.bucket, keyPrefix, outRoot, version, taken),
      );
      opts.onProgress?.(entries.length, versions.length);
    }
    await mkdir(outRoot, { recursive: true, mode: DIR_MODE });
    await writeFile(path.join(outRoot, INDEX_FILE), JSON.stringify(entries, null, 2), {
      mode: FILE_MODE,
    });
    return { entries, failedCount: entries.filter((e) => e.outcome === 'failed').length };
  } finally {
    envelopes?.close();
    s3.destroy();
  }
}

/** Every data version (no delete markers) in scope, oldest first per key. */
async function listVersions(
  s3: S3Client,
  bucket: string,
  keyPrefix: string,
  opts: RecoverObjectsOptions,
): Promise<ListedVersion[]> {
  const listed: ListedVersion[] = [];
  let keyMarker: string | undefined;
  let versionIdMarker: string | undefined;
  do {
    const page = await s3.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: keyPrefix + (opts.key ?? ''),
        KeyMarker: keyMarker,
        VersionIdMarker: versionIdMarker,
      }),
    );
    for (const v of page.Versions ?? []) {
      if (!v.Key || !v.VersionId || !v.LastModified) continue;
      const key = v.Key.startsWith(keyPrefix) ? v.Key.slice(keyPrefix.length) : v.Key;
      if (opts.key !== undefined && key !== opts.key) continue;
      if (isReservedKey(key)) continue;
      if (v.LastModified < opts.since) continue;
      listed.push({ key, versionId: v.VersionId, lastModified: v.LastModified });
    }
    keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined;
    versionIdMarker = page.IsTruncated ? page.NextVersionIdMarker : undefined;
  } while (keyMarker);
  return listed.sort(
    (a, b) =>
      a.key.localeCompare(b.key) ||
      a.lastModified.getTime() - b.lastModified.getTime() ||
      a.versionId.localeCompare(b.versionId),
  );
}

async function recoverVersion(
  s3: S3Client,
  envelopes: KeyEnvelopeService,
  bucket: string,
  keyPrefix: string,
  outRoot: string,
  version: ListedVersion,
  taken: Set<string>,
): Promise<RecoveryIndexEntry> {
  const base = {
    key: version.key,
    versionId: version.versionId,
    lastModified: version.lastModified.toISOString(),
  };
  const objectRef = { Bucket: bucket, Key: keyPrefix + version.key, VersionId: version.versionId };
  let invoiceNumber: string | undefined;
  try {
    const head = await s3.send(new HeadObjectCommand(objectRef));
    const meta = fromObjectMetadata(head.Metadata);
    invoiceNumber = meta.invoiceNumber;
    const format = meta.wrappedDekVersion;
    if (format === undefined || !isKnownWrappedDekVersion(format)) {
      throw new Error(`envelope format unknown: ${String(format)}`);
    }
    if (format === 1 && !meta.legacyWrappedDek) {
      throw new Error('version-1 object metadata carries no wrapped envelope');
    }
    // The key comes from the bucket listing — untrusted. Refuse any key
    // that would resolve outside the output directory.
    const dir = path.join(FILES_DIR, path.dirname(version.key));
    if (
      !(path.join(outRoot, dir) + path.sep).startsWith(path.join(outRoot, FILES_DIR) + path.sep)
    ) {
      throw new Error('object key escapes the output directory');
    }

    const response = await s3.send(new GetObjectCommand(objectRef));
    const body = await response.Body!.transformToByteArray();
    // Version 2 carries its envelope in the body header, version 1 in
    // metadata (ADR-0024 § Envelope format version).
    const { envelope, ciphertext } =
      format === 2
        ? parseObjectBody(body)
        : { envelope: Buffer.from(meta.legacyWrappedDek!, 'base64'), ciphertext: body };
    const dek = await envelopes.unwrap(envelope);
    const plaintext = decryptInPlace(ciphertext, dek);

    const stem = invoiceNumber ?? path.basename(version.key).replace(/\.orig$/, '');
    const file = freeName(path.join(dir, sanitizeSegment(stem)), endingOf(plaintext), taken);
    await mkdir(path.join(outRoot, dir), { recursive: true, mode: DIR_MODE });
    await writeFile(path.join(outRoot, file), plaintext, { mode: FILE_MODE });
    return { ...base, outcome: 'recovered', file, ...numberField(invoiceNumber) };
  } catch (err) {
    const error = formatErrorChain(err);
    return { ...base, outcome: 'failed', error, ...numberField(invoiceNumber) };
  }
}

function numberField(invoiceNumber: string | undefined): { invoiceNumber?: string } {
  return invoiceNumber !== undefined ? { invoiceNumber } : {};
}

/** Metadata and object keys come from the bucket: one safe path segment. */
function sanitizeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '_');
}

/** The ending of the file's type; none for a type the app does not store. */
function endingOf(plaintext: Uint8Array): string {
  const start = Buffer.from(plaintext.subarray(0, FILE_START_LENGTH)).toString('latin1');
  const mimes = Object.keys(FILE_MARKS) as AttachmentMime[];
  const mime = mimes.find((m) => start.startsWith(FILE_MARKS[m][1], FILE_MARKS[m][0]));
  return mime ? splitFileName('', mime)[1] : '';
}

/** `stem + ending`, or `stem (2) + ending` when an earlier version has that name. */
function freeName(stem: string, ending: string, taken: Set<string>): string {
  let name = stem + ending;
  for (let n = 2; taken.has(name); n++) name = `${stem} (${n})${ending}`;
  taken.add(name);
  return name;
}
