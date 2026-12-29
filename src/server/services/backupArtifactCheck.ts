/**
 * Checks a decrypted backup against its manifest sidecar: restore the
 * dump, recompute the manifest, compare table by table.
 *
 * One implementation for every path that verifies an existing backup:
 * the in-container drill (`backup-drill.ts`, AC-619) and the operator's
 * workstation drill and restore (`backupOperator.ts`, #1241). A second
 * copy of the comparison would let the two drift, and a drift reads as
 * a corrupt backup.
 */

import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { firstDivergingTable, type Manifest, type VerifyManifestFn } from './backup.js';
import { formatErrorChain } from '../format-error-chain.js';

/** The decrypted sidecar is file input: checked before it is compared. */
const manifestSchema = z.record(
  z.string(),
  z.object({ rowCount: z.number(), checksum: z.string() }),
);

export type ArtifactCheck =
  | { ok: true }
  | { ok: false; stage: 'manifest-unreadable' }
  | { ok: false; stage: 'verify'; message: string }
  | { ok: false; stage: 'mismatch'; table: string };

export async function checkArtifact(
  dumpFile: string,
  manifestFile: string,
  verifyManifest: VerifyManifestFn,
): Promise<ArtifactCheck> {
  let expected: Manifest;
  try {
    expected = manifestSchema.parse(JSON.parse(await readFile(manifestFile, 'utf-8')));
  } catch {
    return { ok: false, stage: 'manifest-unreadable' };
  }

  let restored: Manifest;
  try {
    restored = await verifyManifest(dumpFile);
  } catch (err) {
    return { ok: false, stage: 'verify', message: formatErrorChain(err) };
  }

  const table = firstDivergingTable(expected, restored);
  return table === null ? { ok: true } : { ok: false, stage: 'mismatch', table };
}
