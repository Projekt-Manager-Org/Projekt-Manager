/**
 * Throwaway `age` key pairs for tests and per-run dev/E2E identities.
 *
 * The key type is always explicit: `age-keygen`'s default changed to
 * post-quantum in v1.4.0, so relying on it ties a test to the installed
 * version. Backup and active binary keys are post-quantum (#1228, #1240);
 * X25519 stays for retired binary keys written before #1240.
 *
 * Needs the system `age-keygen` (CONTRIBUTING.md § Runtime Requirements);
 * a missing binary fails the caller, never skips it.
 */

import { execFileSync } from 'node:child_process';

export type AgeKeyType = 'pq' | 'x25519';

export interface AgeKeyPair {
  /** The private identity line, `AGE-SECRET-KEY-…`. */
  identity: string;
  /** The public recipient, `age1…`. */
  recipient: string;
}

const KEY_TYPE_FLAG: Record<AgeKeyType, string> = { pq: '-pq', x25519: '-pq=false' };

export function ageKeyPair(type: AgeKeyType): AgeKeyPair {
  // stderr ignored: age-keygen prints the public key there, and age
  // v1.4 adds a legacy-key warning for X25519.
  const file = execFileSync('age-keygen', [KEY_TYPE_FLAG[type]], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const identity = file.split('\n').find((line) => line.startsWith('AGE-SECRET-KEY-'));
  if (!identity) throw new Error('age-keygen printed no AGE-SECRET-KEY line');
  const recipient = execFileSync('age-keygen', ['-y'], {
    input: identity,
    encoding: 'utf-8',
    stdio: ['pipe', 'pipe', 'ignore'],
  }).trim();
  return { identity, recipient };
}
