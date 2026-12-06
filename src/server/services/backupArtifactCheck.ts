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

import { z } from 'zod';
import { errorMessage, type Manifest, type VerifyManifestFn } from './backup.js';

/** The decrypted sidecar is file input: checked before it is compared. */
const manifestSchema = z.record(
  z.string(),
  z.object({ rowCount: z.number(), checksum: z.string() }),
);

export type ArtifactCheck =
  | { ok: true }
  | { ok: false; stage: 'manifest-unreadable' }
  | { ok: false; stage: 'verify-not-wired' }
  | { ok: false; stage: 'verify'; message: string }
  | { ok: false; stage: 'mismatch'; table: string };

/**
 * `verifyManifest` is optional so a caller that forgot to wire it gets a
 * failure, never a pass: an unverified backup must not read green.
 */
export async function checkArtifact(
  dump: Uint8Array,
  manifestPlain: Uint8Array,
  verifyManifest: VerifyManifestFn | undefined,
): Promise<ArtifactCheck> {
  let expected: Manifest;
  try {
    expected = manifestSchema.parse(JSON.parse(new TextDecoder().decode(manifestPlain)));
  } catch {
    return { ok: false, stage: 'manifest-unreadable' };
  }
  if (!verifyManifest) return { ok: false, stage: 'verify-not-wired' };

  let restored: Manifest;
  try {
    restored = await verifyManifest(dump);
  } catch (err) {
    return { ok: false, stage: 'verify', message: errorMessage(err) };
  }

  const table = firstDivergingTable(expected, restored);
  return table === null ? { ok: true } : { ok: false, stage: 'mismatch', table };
}

/**
 * First table, in name order, whose row count or checksum differs, or
 * that only one side has. Name order makes the reported table
 * deterministic across runs.
 */
function firstDivergingTable(source: Manifest, restore: Manifest): string | null {
  const allTables = new Set([...Object.keys(source), ...Object.keys(restore)]);
  for (const table of [...allTables].sort()) {
    const s = source[table];
    const r = restore[table];
    if (!s || !r) return table;
    if (s.rowCount !== r.rowCount) return table;
    if (s.checksum !== r.checksum) return table;
  }
  return null;
}
