/**
 * The binary recovery tool (ADR-0024 § Self-describing objects).
 *
 * The tool decrypts object versions written since a cutoff using only the
 * binary keyring and each object's own envelope — no database. Version 2
 * carries the envelope in the body header, version 1 (written before
 * #1240, X25519) in object metadata; both must recover. It is the
 * Layer 2 disaster-recovery path for objects whose rows a restore dropped
 * and the monthly binary-key drill.
 *
 * Fixtures are written with raw S3 calls, not the app's storage client,
 * so the bucket state is fully controlled: valid objects with no row, an
 * invoice PDF, a version behind a delete marker, a version-1 object under
 * a retired X25519 key, and one object per failure mode. Everything lives under this file's own
 * `STORAGE_KEY_PREFIX` (one per test file); the cutoff excludes the
 * `beforeCutoff` fixture.
 *
 * Tool surface pinned here:
 *   - `recoverObjects({ storage, identityPath, since, key?, outDir })` →
 *     `{ entries, failedCount }`, also written to `<outDir>/index.json`.
 *   - Index entry: `{ key, versionId, lastModified, outcome, file?,
 *     invoiceNumber?, error? }` — `file` relative to `outDir`, present
 *     only on `recovered`. It opens on any computer: an invoice is named by
 *     its number, every file has its type's ending (#1611).
 *   - CLI `scripts/binary-key/recover-objects.ts --identity <path>
 *     --since <ISO> --out <dir> [--key <key>]`, storage from `STORAGE_*`
 *     env; exit 0 when every version recovered, non-zero otherwise.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { ageKeyPair } from '../../test/ageKeys.js';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  DeleteObjectCommand,
  ListObjectVersionsCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getEnv } from '../config/env.js';
import { storageConfigFromEnv } from '../storage/fromEnv.js';
import { KeyEnvelopeService } from '../services/KeyEnvelopeService.js';
import {
  expectedHeader,
  META_INVOICE_NUMBER,
  META_WRAPPED_DEK,
  META_WRAPPED_DEK_VERSION,
} from '../../test/storageObjectMetadata.js';
import { recoverObjects, type RecoveryIndexEntry } from '../services/recoverObjects.js';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const cliPath = path.join(repoRoot, 'scripts/binary-key/recover-objects.ts');

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function encrypt(plaintext: Buffer, dek: Buffer): Buffer {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', dek, nonce);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([nonce, body, cipher.getAuthTag()]);
}

async function wrap(dek: Buffer, recipient: string, identity: string): Promise<string> {
  const svc = new KeyEnvelopeService({ recipient, identity });
  try {
    return Buffer.from(await svc.wrap(dek)).toString('base64');
  } finally {
    svc.close();
  }
}

/** The start of a file of each type the app stores, by the ending it must get. */
const FILE_STARTS: Record<string, Buffer> = {
  jpg: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  webp: Buffer.from('RIFF\x10\x20\x00\x00WEBP', 'latin1'),
  mp4: Buffer.from('\x00\x00\x00\x20ftypisom', 'latin1'),
  pdf: Buffer.from('%PDF-1.7\n'),
  docx: Buffer.from('PK\x03\x04', 'latin1'),
};

function fileOf(ending: string): Buffer {
  return Buffer.concat([FILE_STARTS[ending]!, crypto.randomBytes(32)]);
}

describe('binary recovery tool', () => {
  const env = getEnv();
  const storage = storageConfigFromEnv(env);
  const prefix = storage.keyPrefix ?? '';
  const s3 = new S3Client({
    endpoint: storage.endpoint,
    region: storage.region ?? 'us-east-1',
    credentials: { accessKeyId: storage.accessKey, secretAccessKey: storage.secretKey },
    forcePathStyle: true,
  });
  const identityPath = env.BINARY_AGE_IDENTITY_PATH!;
  const recipient = env.BINARY_AGE_RECIPIENT!;
  const identity = readFileSync(identityPath, 'utf8').trim();
  const ns = `attachments/recover-${crypto.randomUUID()}`;
  const outDirs: string[] = [];

  const plaintexts = new Map<string, Buffer>();
  let cutoff: Date;
  /** After the last fixture write; every listed version was written before it. */
  let writtenBy: Date;
  /** `[key, versionId]` of every version written, in write order. */
  const writtenVersions: Array<[string, string]> = [];
  let orphanFirstPlaintext: Buffer;
  /** Not the deployed key — `legacyRetired` is wrapped to it. */
  let other: { identity: string; recipient: string };

  async function put(key: string, body: Buffer, metadata: Record<string, string>) {
    const { VersionId } = await s3.send(
      new PutObjectCommand({
        Bucket: storage.bucket,
        Key: prefix + key,
        Body: body,
        ContentType: 'application/octet-stream',
        Metadata: metadata,
      }),
    );
    writtenVersions.push([key, VersionId!]);
  }

  /** Version-2 body: the envelope's header, then the ciphertext. */
  function v2Body(envelopeBase64: string, ciphertext: Buffer): Buffer {
    return Buffer.concat([expectedHeader(envelopeBase64), ciphertext]);
  }

  /** Valid version-2 object: fresh DEK, real envelope; remembers its plaintext. */
  async function putValid(
    key: string,
    extra: Record<string, string> = {},
    plaintext: Buffer = crypto.randomBytes(64),
  ) {
    const dek = crypto.randomBytes(32);
    await put(key, v2Body(await wrap(dek, recipient, identity), encrypt(plaintext, dek)), {
      [META_WRAPPED_DEK_VERSION]: '2',
      ...extra,
    });
    plaintexts.set(key, plaintext);
  }

  function outDir(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'recover-objects-'));
    outDirs.push(dir);
    return dir;
  }

  const keys = {
    beforeCutoff: `${ns}/before.orig`,
    orphan: `${ns}/orphan.orig`,
    invoice: `invoices/recover-${crypto.randomUUID()}/inv.orig`,
    hidden: `${ns}/hidden.orig`,
    noMetadata: `${ns}/no-metadata.orig`,
    unknownVersion: `${ns}/unknown-version.orig`,
    legacyRetired: `${ns}/legacy-retired.orig`,
    tampered: `${ns}/tampered.orig`,
    badHeader: `${ns}/bad-header.orig`,
    invoiceBadEnvelope: `invoices/recover-${crypto.randomUUID()}/bad.orig`,
    probe: '__probe/upload',
  };

  beforeAll(async () => {
    await putValid(keys.beforeCutoff);
    await sleep(1100);
    cutoff = new Date();
    await sleep(1100);

    await putValid(keys.orphan);
    orphanFirstPlaintext = plaintexts.get(keys.orphan)!;
    await putValid(keys.orphan); // second version of the same key
    await putValid(keys.invoice, { [META_INVOICE_NUMBER]: 'RE-2026-0042' });
    await putValid(keys.hidden);
    await s3.send(new DeleteObjectCommand({ Bucket: storage.bucket, Key: prefix + keys.hidden }));

    // A valid version-2 body with no version metadata: the version is
    // never defaulted, so even a well-formed object is not read.
    const dekN = crypto.randomBytes(32);
    await put(
      keys.noMetadata,
      v2Body(await wrap(dekN, recipient, identity), encrypt(crypto.randomBytes(64), dekN)),
      {},
    );

    const dekV = crypto.randomBytes(32);
    await put(
      keys.unknownVersion,
      v2Body(await wrap(dekV, recipient, identity), encrypt(crypto.randomBytes(64), dekV)),
      { [META_WRAPPED_DEK_VERSION]: '3' },
    );

    // Version 1, as written before #1240: X25519 envelope in metadata,
    // body is the ciphertext alone. Its key is retired, not deployed.
    other = ageKeyPair('x25519');
    const dekL = crypto.randomBytes(32);
    const plaintextL = crypto.randomBytes(64);
    plaintexts.set(keys.legacyRetired, plaintextL);
    await put(keys.legacyRetired, encrypt(plaintextL, dekL), {
      [META_WRAPPED_DEK]: await wrap(dekL, other.recipient, other.identity),
      [META_WRAPPED_DEK_VERSION]: '1',
    });

    const dekT = crypto.randomBytes(32);
    const tampered = encrypt(crypto.randomBytes(64), dekT);
    tampered[20] ^= 0xff;
    await put(keys.tampered, v2Body(await wrap(dekT, recipient, identity), tampered), {
      [META_WRAPPED_DEK_VERSION]: '2',
    });

    // A length prefix that runs past the end of the body.
    const badHeader = Buffer.alloc(4);
    badHeader.writeUInt32BE(5000, 0);
    await put(keys.badHeader, Buffer.concat([badHeader, crypto.randomBytes(64)]), {
      [META_WRAPPED_DEK_VERSION]: '2',
    });

    // Well-formed header, an envelope `age` cannot open.
    await put(
      keys.invoiceBadEnvelope,
      v2Body(
        Buffer.concat([Buffer.from('age-encryption.org/v1\n'), crypto.randomBytes(240)]).toString(
          'base64',
        ),
        encrypt(crypto.randomBytes(64), crypto.randomBytes(32)),
      ),
      { [META_WRAPPED_DEK_VERSION]: '2', [META_INVOICE_NUMBER]: 'ST-2026-0007' },
    );

    await put(keys.probe, Buffer.from('x'), {});
    writtenBy = new Date();
    // A write time taken at recovery would fall after `writtenBy`, even
    // truncated to the second.
    await sleep(1100);
  });

  afterAll(() => {
    s3.destroy();
    for (const dir of outDirs) rmSync(dir, { recursive: true, force: true });
  });

  it('AC-441, AC-443, AC-444: recovers every version since the cutoff from the object alone and lists failures', async () => {
    const dir = outDir();
    // Listed in pages of one: a real list has several, and one can end
    // between two versions of a key.
    const realSend = S3Client.prototype.send;
    const send = vi.spyOn(S3Client.prototype, 'send').mockImplementation(function (
      this: S3Client,
      command: unknown,
    ) {
      if (command instanceof ListObjectVersionsCommand) command.input.MaxKeys = 1;
      return Reflect.apply(realSend, this, [command]);
    } as never);
    const result = await recoverObjects({ storage, identityPath, since: cutoff, outDir: dir });
    send.mockRestore();

    // One entry per version since the cutoff, by its own version id:
    // 4 recovered (two versions of `orphan`) + 6 failed — `legacyRetired`
    // among them, its key not being in this keyring.
    const sinceCutoff = writtenVersions.filter(
      ([key]) => key !== keys.beforeCutoff && key !== keys.probe,
    );
    expect(sinceCutoff).toHaveLength(10);
    expect(result.entries.map((e) => [e.key, e.versionId]).sort()).toEqual(sinceCutoff.sort());
    const byKey = new Map<string, RecoveryIndexEntry[]>();
    for (const e of result.entries) byKey.set(e.key, [...(byKey.get(e.key) ?? []), e]);
    const only = (key: string) => {
      const entries = byKey.get(key) ?? [];
      expect(entries, key).toHaveLength(1);
      return entries[0]!;
    };
    const plaintextOf = (entry: RecoveryIndexEntry) => readFileSync(path.join(dir, entry.file!));

    // Recovered: no row behind any of them; the hidden one sits behind a
    // delete marker. Plaintext must round-trip byte-equal.
    const orphanVersions = byKey.get(keys.orphan) ?? [];
    expect(orphanVersions.map((e) => e.outcome)).toEqual(['recovered', 'recovered']);
    const orphanPlaintexts = orphanVersions.map(plaintextOf);
    expect(orphanPlaintexts).toContainEqual(orphanFirstPlaintext);
    expect(orphanPlaintexts).toContainEqual(plaintexts.get(keys.orphan));

    for (const key of [keys.invoice, keys.hidden]) {
      const entry = only(key);
      expect(entry).toMatchObject({ outcome: 'recovered' });
      expect(Buffer.compare(plaintextOf(entry), plaintexts.get(key)!)).toBe(0);
    }
    for (const entry of result.entries) {
      const writeTime = new Date(entry.lastModified).getTime();
      expect(writeTime, entry.key).toBeGreaterThanOrEqual(cutoff.getTime());
      expect(writeTime, entry.key).toBeLessThanOrEqual(writtenBy.getTime());
    }
    expect(only(keys.invoice).invoiceNumber).toBe('RE-2026-0042');

    // Failed: listed with an error, no plaintext; the invoice number of a
    // failed version still reaches the index (the DR numbering bump reads it).
    for (const key of [
      keys.noMetadata,
      keys.unknownVersion,
      keys.legacyRetired,
      keys.tampered,
      keys.badHeader,
      keys.invoiceBadEnvelope,
    ]) {
      const entry = only(key);
      expect(entry, key).toMatchObject({ outcome: 'failed' });
      expect(entry.error, key).toMatch(/.+/);
      expect(entry.file, key).toBeUndefined();
    }
    expect(only(keys.invoiceBadEnvelope).invoiceNumber).toBe('ST-2026-0007');
    expect(result.failedCount).toBe(6);

    // Nothing but the index and the recovered plaintexts lands on disk —
    // a failed version leaves no partial or unauthenticated output.
    const written = readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((d) => d.isFile())
      .map((d) => path.relative(dir, path.join(d.parentPath, d.name)))
      .sort();
    const expected = [
      'index.json',
      ...result.entries.filter((e) => e.outcome === 'recovered').map((e) => e.file!),
    ].sort();
    expect(written).toEqual(expected);

    // Not read: before the cutoff, and the reserved deploy-probe namespace.
    expect(byKey.has(keys.beforeCutoff)).toBe(false);
    expect(byKey.has(keys.probe)).toBe(false);

    // The index on disk is the same list.
    const onDisk = JSON.parse(readFileSync(path.join(dir, 'index.json'), 'utf8'));
    expect(onDisk).toEqual(result.entries);
  });

  it('names an invoice by its number and gives every file the ending of its type', async () => {
    const start = new Date();
    const project = crypto.randomUUID();
    const files = Object.keys(FILE_STARTS).map((ending) => ({
      ending,
      id: crypto.randomUUID() as string,
    }));
    for (const { ending, id } of files) {
      await putValid(`attachments/${project}/${id}.orig`, {}, fileOf(ending));
    }
    const photo = files[0]!.id;
    await putValid(`attachments/${project}/${photo}.thumb`, {}, fileOf('jpg'));
    await putValid(`attachments/${project}/${photo}.orig`, {}, fileOf('jpg')); // second version
    // An attempt to issue that was cut off, and the invoice that got the number.
    for (const id of [crypto.randomUUID(), crypto.randomUUID()]) {
      const number = { [META_INVOICE_NUMBER]: 'RE-2026-0248' };
      await putValid(`invoices/${project}/${id}.orig`, number, fileOf('pdf'));
    }
    const unnamed = crypto.randomUUID();
    await putValid(`invoices/${project}/${unnamed}.orig`, {}, fileOf('pdf'));

    const dir = outDir();
    const progress: Array<[number, number]> = [];
    const { entries } = await recoverObjects({
      storage,
      identityPath,
      since: new Date(start.getTime() - 1000),
      outDir: dir,
      onProgress: (done, total) => progress.push([done, total]),
    });

    const mine = entries.filter((e) => e.key.includes(project));
    expect(mine.map((e) => e.file).sort()).toEqual(
      [
        ...files.map(({ id, ending }) => `files/attachments/${project}/${id}.${ending}`),
        `files/attachments/${project}/${photo}.thumb.jpg`,
        `files/attachments/${project}/${photo} (2).jpg`,
        `files/invoices/${project}/RE-2026-0248.pdf`,
        `files/invoices/${project}/RE-2026-0248 (2).pdf`,
        `files/invoices/${project}/${unnamed}.pdf`,
      ].sort(),
    );
    // The older version keeps the plain name.
    const versions = mine.filter((e) => e.key === `attachments/${project}/${photo}.orig`);
    expect(versions.map((e) => path.basename(e.file!))).toEqual([
      `${photo}.jpg`,
      `${photo} (2).jpg`,
    ]);

    expect(progress.at(0)).toEqual([1, entries.length]);
    expect(progress.at(-1)).toEqual([entries.length, entries.length]);
  });

  it('AC-442: with a key, reads only that key and still applies the cutoff', async () => {
    const recent = await recoverObjects({
      storage,
      identityPath,
      since: cutoff,
      key: keys.orphan,
      outDir: outDir(),
    });
    expect(recent.entries.map((e) => [e.key, e.outcome])).toEqual([
      [keys.orphan, 'recovered'],
      [keys.orphan, 'recovered'],
    ]);

    const old = await recoverObjects({
      storage,
      identityPath,
      since: cutoff,
      key: keys.beforeCutoff,
      outDir: outDir(),
    });
    expect(old.entries).toEqual([]);

    // The key matches exactly, not as a prefix of longer keys.
    const prefixOnly = await recoverObjects({
      storage,
      identityPath,
      since: cutoff,
      key: `${ns}/orphan`,
      outDir: outDir(),
    });
    expect(prefixOnly.entries).toEqual([]);
  });

  it('AC-441: with a keyring, recovers version 2 under its active key and version 1 under a retired X25519 key', async () => {
    const keyringPath = path.join(outDir(), 'keyring');
    writeFileSync(keyringPath, `${identity}\n${other.identity}\n`, { mode: 0o600 });
    for (const key of [keys.invoice, keys.legacyRetired]) {
      const dir = outDir();
      const { entries } = await recoverObjects({
        storage,
        identityPath: keyringPath,
        since: cutoff,
        key,
        outDir: dir,
      });
      expect(
        entries.map((e) => e.outcome),
        key,
      ).toEqual(['recovered']);
      expect(readFileSync(path.join(dir, entries[0]!.file!)), key).toEqual(plaintexts.get(key));
    }
  });

  it('AC-441, AC-444: CLI runs without a database, exits 0 when every version recovered and non-zero when any failed', async () => {
    const run = async (key: string, since = cutoff.toISOString()) => {
      const dir = outDir();
      const args = ['tsx', cliPath, '--identity', identityPath, '--since', since];
      args.push('--out', dir, '--key', key);
      // No database reachable: the tool must not need one. Pointing
      // DATABASE_URL at a dead port (rather than only unsetting it) keeps a
      // `.env` loader from filling it back in.
      const env = {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([name]) => !name.startsWith('POSTGRES_')),
        ),
        DATABASE_URL: 'postgres://nobody@127.0.0.1:1/none',
      };
      const exitCode = await execFileAsync('npx', args, { cwd: repoRoot, env }).then(
        () => 0,
        (err: { code?: number }) => err.code ?? -1,
      );
      const indexPath = path.join(dir, 'index.json');
      const index = existsSync(indexPath) ? JSON.parse(readFileSync(indexPath, 'utf8')) : null;
      return { exitCode, index: index as RecoveryIndexEntry[] | null };
    };

    const [ok, failed, old, offsetless] = await Promise.all([
      run(keys.invoice),
      run(keys.tampered),
      run(keys.beforeCutoff),
      run(keys.invoice, cutoff.toISOString().replace('Z', '')),
    ]);
    expect(ok.exitCode).toBe(0);
    expect(ok.index!.map((e) => e.outcome)).toEqual(['recovered']);

    expect(failed.exitCode).not.toBe(0);
    expect(failed.index!.map((e) => e.outcome)).toEqual(['failed']);

    // Written on the cutoff's day, before its time.
    expect(old).toEqual({ exitCode: 0, index: [] });

    // A cutoff without an explicit offset would be read as local time and
    // shift the window — refused as a usage error, nothing read.
    expect(offsetless.exitCode).toBe(2);
    expect(offsetless.index).toBeNull();
  }, 30_000);
});
