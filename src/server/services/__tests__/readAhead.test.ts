/** Unit tests: how many reads run at once (#1653). Order and faults: `data-exchange-export-archive.test.ts`. */

import { describe, it, expect } from 'vitest';
import { setImmediate as settle } from 'node:timers/promises';

import { readAhead } from '../readAhead.js';

/** Reads files of the given sizes, three at once and ten bytes at most; `read` grows with each read started. */
function readAheadOf(sizes: number[]) {
  const started: number[] = [];
  async function* source() {
    yield* sizes;
  }
  const results = readAhead(source(), {
    maxItems: () => 3,
    maxBytes: 10,
    sizeOf: (size) => size,
    read: async (size) => void started.push(size),
  });
  return { started, results };
}

describe('readAhead', () => {
  it('#1653: starts a read only when the files not yet taken leave room for it', async () => {
    const { started, results } = readAheadOf([1, 2, 3, 4, 5, 6]);

    await results.next();
    await settle();
    // A consumer that takes no more, as a zip on a slow disk.
    expect(started).toEqual([1, 2, 3]);

    await results.next();
    await settle();
    // 2 + 3 + 4 bytes.
    expect(started).toEqual([1, 2, 3, 4]);

    await results.next();
    await settle();
    // 3 + 4 bytes, and 5 more would be too many.
    expect(started).toEqual([1, 2, 3, 4]);
  });

  it('#1653: reads a file above the limit alone', async () => {
    const { started, results } = readAheadOf([1, 50, 2]);

    await results.next();
    await settle();
    expect(started).toEqual([1]);

    await results.next();
    await settle();
    expect(started).toEqual([1, 50]);

    await results.next();
    expect(started).toEqual([1, 50, 2]);
    expect(await results.next()).toMatchObject({ done: true });
  });
});
