/**
 * Splitting a ZIP download into bulk-download requests: every file
 * lands in exactly one request, in order, and no request exceeds a
 * bulk-download cap (AC-415), so a download of any size goes through
 * (AC-804).
 */

import { describe, it, expect } from 'vitest';
import { bulkFetchBatches } from '@/domain/bulkFetchBatches';

const CAPS = { maxFiles: 3, maxBytes: 100 };

const file = (id: string, sizeBytes: number) => ({ id, sizeBytes });

describe('bulkFetchBatches (AC-804)', () => {
  it('keeps every file exactly once and in order, with no batch over a cap', () => {
    const sizes = [10, 90, 5, 5, 40, 40, 30, 100, 1, 1, 1, 1, 60, 50];
    const files = sizes.map((s, i) => file(`f-${i}`, s));

    const batches = bulkFetchBatches(files, CAPS);

    expect(batches.flat()).toEqual(files);
    for (const batch of batches) {
      expect(batch.length).toBeGreaterThan(0);
      expect(batch.length).toBeLessThanOrEqual(CAPS.maxFiles);
      expect(batch.reduce((sum, f) => sum + f.sizeBytes, 0)).toBeLessThanOrEqual(CAPS.maxBytes);
    }
  });
});
