/**
 * Shared fixtures for the Layer 2 backup integration tests.
 *
 * Kept separate from the tests so every file imports the same fake
 * encrypt + stub uploader and cannot drift on behaviors like upload
 * recording or the encryption envelope shape.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { sql } from 'drizzle-orm';
import type { Database } from '../server/db/connection.js';
import {
  computeManifest,
  type BackupStatusMirror,
  type RunBackupOptions,
} from '../server/services/backup.js';

/**
 * Minimal re-declaration of the upload contract. Keep in sync with
 * `src/server/services/backup.ts::BackupUploader` — a drift surfaces
 * as a type error at the tests' `runBackup` call sites, not here.
 */
export interface BackupUploader {
  upload(key: string, file: string, contentType: string): Promise<void>;
  putStatusMirror(status: unknown): Promise<void>;
}

/**
 * Shape of the per-table manifest the backup service emits and the
 * tests perturb for Tier 1 mismatch scenarios. Mirrors the contract
 * documented in
 * [ADR-0020 §Decision](../../docs/adr/0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md#decision):
 * one entry per table keyed by table name, carrying the row count and
 * the deterministic content checksum. `services/backup.ts` owns the
 * authoritative type; this copy lets the tests annotate callback params
 * without falling back to implicit `any`.
 */
export type Manifest = Record<string, { rowCount: number; checksum: string }>;

export const PG_DUMP_MAGIC = 'PGDMP';
export const AGE_ARMOR_PREFIX = 'age-encryption.org/';
export const STAND_IN_DUMP = new TextEncoder().encode(`${PG_DUMP_MAGIC} stand-in`);

/**
 * Stub uploader that records every call, with the content the file had
 * then: a run deletes its files. No network, no object store.
 * Tests assert on the recorded call lists and spies.
 */
export function makeStubUploader(overrides: Partial<BackupUploader> = {}): {
  uploader: BackupUploader;
  uploads: Array<{ key: string; data: Uint8Array; contentType: string }>;
  mirrorCalls: unknown[];
} {
  const uploads: Array<{ key: string; data: Uint8Array; contentType: string }> = [];
  const mirrorCalls: unknown[] = [];
  const uploader: BackupUploader = {
    upload: overrides.upload
      ? overrides.upload
      : async (key, file, contentType) => {
          uploads.push({ key, data: new Uint8Array(await readFile(file)), contentType });
        },
    putStatusMirror: overrides.putStatusMirror
      ? overrides.putStatusMirror
      : async (status) => {
          mirrorCalls.push(status);
        },
  };
  return { uploader, uploads, mirrorCalls };
}

/**
 * Test-side encryption stub. Produces an "age-like" envelope —
 * enough for AC-167 to tell the encryptor's output from the plaintext. Production encrypts with real age (`ageEncrypt`); this stub
 * exists so the suite needs no key material.
 */
export async function fakeEncrypt(plainFile: string, cipherFile: string): Promise<void> {
  await writeFile(cipherFile, fakeCiphertext(await readFile(plainFile)));
}

/** What `fakeEncrypt` makes of these bytes. */
export function fakeCiphertext(plaintext: Uint8Array): Uint8Array {
  const header = new TextEncoder().encode(`${AGE_ARMOR_PREFIX}v1\n`);
  const out = new Uint8Array(header.byteLength + plaintext.byteLength);
  out.set(header, 0);
  // Flip every byte so the payload is not readable even without a key —
  // the important property is "not the original bytes", not "semantically
  // secure". Real age replaces this.
  for (let i = 0; i < plaintext.byteLength; i += 1) {
    out[header.byteLength + i] = plaintext[i] ^ 0xff;
  }
  return out;
}

/**
 * Stand-ins for `pg_dump` and the throwaway restore, which need the backup
 * image: a dump that only looks like one, and a restored copy that is the
 * source read a second time.
 */
export function standInDumpAndVerify(
  db: Database,
): Pick<RunBackupOptions, 'dumpSource' | 'verifyManifest'> {
  return {
    dumpSource: (_snapshotId, file) => writeFile(file, STAND_IN_DUMP),
    verifyManifest: () => computeManifest(db),
  };
}

/** The row's `mirror_error` column, which the mirror object leaves out (data-model.md §5.9). */
export async function readMirrorError(db: Database): Promise<string | null> {
  const rows = await db.execute(sql`SELECT mirror_error FROM meta_backup_status`);
  return (rows.rows[0] as { mirror_error: string | null }).mirror_error;
}

/**
 * The `meta_backup_status` row in the status mirror's explicit-null
 * shape. Raw SQL on purpose: AC-617 assertions compare the mirror to
 * the DB independently of the service's own row-to-mirror conversion.
 */
export async function readStatusRowAsMirror(db: Database): Promise<BackupStatusMirror> {
  const rows = await db.execute(
    sql`SELECT last_backup_at, last_backup_ok, last_backup_error, last_drill_at, last_drill_ok,
               last_drill_error, updated_at
        FROM meta_backup_status`,
  );
  const r = rows.rows[0] as Record<string, unknown>;
  const iso = (v: unknown): string | null =>
    v === null ? null : new Date(v as string | Date).toISOString();
  return {
    lastBackupAt: iso(r.last_backup_at),
    lastBackupOk: r.last_backup_ok as boolean,
    lastBackupError: r.last_backup_error as string | null,
    lastDrillAt: iso(r.last_drill_at),
    lastDrillOk: r.last_drill_ok as boolean | null,
    lastDrillError: r.last_drill_error as string | null,
    updatedAt: new Date(r.updated_at as string | Date).toISOString(),
  };
}
