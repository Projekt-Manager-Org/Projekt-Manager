/**
 * Full vitest runs wait for their turn in the test queue (#1441); see
 * `scripts/hold-test-queue.sh`. Runs with a filter and watch mode do not: the
 * first are meant to be short, the second never ends.
 *
 * No teardown: the holder ends with this process.
 */

import { spawn } from 'node:child_process';
import path from 'node:path';
import type { TestProject } from 'vitest/node';

const HOLDER = path.resolve(import.meta.dirname, '../../scripts/hold-test-queue.sh');

// Vitest calls this once per project and once for the root, and may load the
// module anew each time. A second attempt would wait for the first one forever.
const TURN: unique symbol = Symbol.for('projekt-manager.test-queue');
const shared = globalThis as { [TURN]?: Promise<void> };

export default async function waitForTurn({ vitest }: TestProject): Promise<void> {
  // Internal to vitest, no public API has it. Should an upgrade rename it, runs
  // with a filter wait as well.
  const { filenamePattern } = vitest as { filenamePattern?: string[] };
  if (vitest.config.watch || filenamePattern?.length) return;
  await (shared[TURN] ??= holdQueue());
}

function holdQueue(): Promise<void> {
  const holder = spawn(HOLDER, [String(process.pid)], { stdio: ['ignore', 'pipe', 'inherit'] });
  return new Promise((resolve, reject) => {
    holder.once('error', reject);
    holder.once('exit', (code) => reject(new Error(`Test queue: holder exited with ${code}`)));
    holder.stdout.once('data', () => {
      // Neither the holder nor its pipe may keep a finished run alive.
      holder.stdout.destroy();
      holder.unref();
      resolve();
    });
  });
}
