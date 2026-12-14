/**
 * Splits a ZIP download into bulk-download requests, in order, none over
 * a bulk-download cap (AC-415), so a download of any size goes through
 * (AC-804). Sizes are the plaintext sizes the server sums for the cap.
 */

export interface BulkFetchCaps {
  maxFiles: number;
  maxBytes: number;
}

export function bulkFetchBatches<T extends { sizeBytes: number }>(
  files: readonly T[],
  caps: BulkFetchCaps,
): T[][] {
  const batches: T[][] = [];
  let batch: T[] = [];
  let bytes = 0;
  for (const file of files) {
    if (
      batch.length > 0 &&
      (batch.length === caps.maxFiles || bytes + file.sizeBytes > caps.maxBytes)
    ) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(file);
    bytes += file.sizeBytes;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}
