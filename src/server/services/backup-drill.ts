/**
 * Layer 2 drill service — Tier 2 verify-on-cycle.
 *
 * Implements verification.md §15.22 AC-168, AC-619, AC-913, AC-914 and the drill half
 * of AC-617 and AC-618. Downloads the latest
 * encrypted dump + manifest, decrypts with the operator-loaded tmpfs
 * identity, restores into an ephemeral Postgres, and compares the
 * restore-side manifest against the sidecar manifest.
 *
 * AC-168 contract (the test-pinned slice):
 *   - When `identityPath` does not exist OR the file is empty: the
 *     drill is SKIPPED. `meta_backup_status.lastDrillAt` and
 *     `lastDrillOk` are NOT touched. `updatedAt` is NOT bumped (a skip
 *     is not a write — bumping updatedAt on a no-op creates a fake
 *     "the row moved" signal with no Tier-2 outcome behind it).
 *   - A skip is NOT a failure. It returns { outcome: 'skipped',
 *     reason: 'key-absent' } so the caller can log it distinctly.
 *
 * Every other outcome is recorded via `recordBackupStatus`: the status
 * row, then the status mirror (AC-617).
 *
 * Production wires the downloader + decrypt against the off-site store + `age -d`.
 * Tests pass stubs; the skip-branch never calls them (the test asserts
 * this by having them throw).
 *
 * Identity material handling (AC-175, ADR-0020):
 *   - The identity file path is read from disk only long enough to
 *     check existence + non-empty.
 *   - The contents are NEVER logged, NEVER included in error messages,
 *     NEVER echoed back through return values.
 *   - Decryption happens by passing the identity PATH to `age -d -i`;
 *     the bytes are never materialized in JS memory outside the
 *     subprocess's own handling.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Database } from '../db/connection.js';
import { getBackupStatus } from '../repositories/backupStatus.js';
import {
  assertWorkSpace,
  recordBackupStatus,
  type StatusMirrorWriter,
  type VerifyManifestFn,
} from './backup.js';
import { checkArtifact } from './backupArtifactCheck.js';
import { withWorkDir } from './backupWorkDir.js';
import { formatErrorChain } from '../format-error-chain.js';

export interface DrillResult {
  outcome: 'ok' | 'failed' | 'skipped';
  /** Populated when outcome !== 'ok'. */
  reason?: string;
  /** Populated when outcome === 'failed'. */
  mismatchedTable?: string;
}

export interface DrillOptions {
  db: Database;
  /** Receives the status mirror after every status write (AC-617). */
  uploader: StatusMirrorWriter;
  /**
   * Path to the tmpfs-resident decryption identity. Resolution rule:
   *   - missing file OR empty file → skip (no state change).
   *   - present & non-empty        → attempt decrypt + verify.
   * The path is inspected only for existence + size; the contents are
   * never read into memory here.
   */
  identityPath: string;
  /**
   * Download the most recent encrypted dump and its encrypted manifest
   * sidecar from the off-site store into `dir`; resolves to their paths.
   * Tests stub it.
   */
  download: (dir: string) => Promise<{ dump: string; manifest: string }>;
  /**
   * Decrypt `cipherFile` into `plainFile` using the identity at
   * `identityPath`. Production shells out to `age -d`; tests stub. The identity
   * path is passed through so the decrypt implementation never has to
   * read the identity bytes in its own frame.
   */
  decrypt: (cipherFile: string, identityPath: string, plainFile: string) => Promise<void>;
  /**
   * Run timestamp. Defaults to `new Date()`. Threaded through so tests
   * can pin the exact `lastDrillAt` value written on ok/failed paths.
   */
  now?: Date;
  /**
   * Verify hook — spawns an ephemeral Postgres, restores the plaintext
   * dump, and recomputes the manifest.
   */
  verifyManifest: VerifyManifestFn;
}

/**
 * Execute one Tier 2 drill. See module header for the skip semantics.
 */
export async function runDrill(opts: DrillOptions): Promise<DrillResult> {
  const identityState = await inspectIdentity(opts.identityPath);
  if (identityState === 'absent' || identityState === 'empty') {
    // AC-168: skip → NO state change: no status row or mirror write.
    return { outcome: 'skipped', reason: 'key-absent' };
  }

  const now = opts.now ?? new Date();
  // Recorded after the files are gone, as in `runBackup`.
  const { error, ...result } = await withWorkDir((dir) => drillInDir(opts, dir)).catch(
    (err: unknown) => failed('setup', formatErrorChain(err)),
  );
  await recordBackupStatus(opts.db, opts.uploader, 'drill', {
    at: now.toISOString(),
    ok: result.outcome === 'ok',
    error,
  });
  return result;
}

/** How a drill that ran ended, with the text for the status record. */
type DrillVerdict = DrillResult & { error: string | null };

function failed(step: string, message: string): DrillVerdict {
  return {
    outcome: 'failed',
    reason: `${step}: ${message}`,
    error: `drill-${step}: ${message}`,
  };
}

/**
 * The drill itself, with its files in `dir`. Every step reports its failure
 * (AC-345) — none may escape to the caller unrecorded.
 */
async function drillInDir(opts: DrillOptions, dir: string): Promise<DrillVerdict> {
  try {
    await assertWorkSpace(opts.db, dir);
  } catch (err) {
    return failed('free-space', formatErrorChain(err));
  }

  let downloaded: { dump: string; manifest: string };
  try {
    downloaded = await opts.download(dir);
  } catch (err) {
    return failed('download', formatErrorChain(err));
  }

  // The identity path is passed through; the identity bytes never enter
  // this frame.
  const dumpFile = path.join(dir, 'dump');
  const manifestFile = path.join(dir, 'manifest.json');
  try {
    await opts.decrypt(downloaded.dump, opts.identityPath, dumpFile);
    await opts.decrypt(downloaded.manifest, opts.identityPath, manifestFile);
  } catch (err) {
    // The reason (wrong key vs. timeout) is kept (AC-345), the identity
    // path is not: an operator tailing logs should not see the literal
    // tmpfs path in an error cue (defense-in-depth).
    return failed('decrypt', formatErrorChain(err).replaceAll(opts.identityPath, '<identity>'));
  }

  const check = await checkArtifact(dumpFile, manifestFile, opts.verifyManifest);
  if (check.ok) return { outcome: 'ok', error: null };
  switch (check.stage) {
    case 'manifest-unreadable':
      return {
        outcome: 'failed',
        reason: 'manifest-unreadable',
        error: 'drill-manifest: unreadable',
      };
    case 'verify':
      return failed('verify', check.message);
    case 'mismatch':
      return {
        outcome: 'failed',
        reason: 'manifest-mismatch',
        mismatchedTable: check.table,
        error: `drill-mismatch on ${check.table}`,
      };
  }
}

/**
 * Convenience re-export for callers that want to observe the last
 * recorded state after a run (e.g., to feed the badge derivation).
 */
export { getBackupStatus };

// ---------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------

/**
 * Identity-path classification. `absent` covers "file does not exist";
 * `empty` covers "file exists but its size is 0" — both are "no key
 * loaded" in the operator flow and must skip identically.
 */
async function inspectIdentity(identityPath: string): Promise<'absent' | 'empty' | 'present'> {
  try {
    const stats = await fs.stat(identityPath);
    if (!stats.isFile()) return 'absent';
    if (stats.size === 0) return 'empty';
    return 'present';
  } catch {
    // ENOENT — the common "no key loaded" state — plus any other stat
    // failure maps to absent. We refuse to distinguish permission
    // errors here because doing so would surface identity-path details
    // in logs; skip silently and the operator re-runs load-backup-key.sh.
    return 'absent';
  }
}
