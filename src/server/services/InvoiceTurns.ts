/**
 * Issuances and cancellations run one after the other (AC-966).
 *
 * Each uploads its PDF inside its transaction, so it holds a DB connection
 * while it waits for the storage. The ones behind it would hold theirs while
 * they wait for the number's row lock, and a storage that does not answer
 * would leave none for anybody else. So they wait here, before they take one.
 *
 * Only the connections are at stake here: what keeps the numbers right is the
 * row lock.
 */

import { STORAGE_CONFIG } from '../config/index.js';

export class InvoiceTurns {
  /** Settles when everyone in line has ended. */
  private line: Promise<void> = Promise.resolve();

  /** Runs `attempt` when its turn comes; rejects when that takes too long. */
  async run<T>(attempt: () => Promise<T>): Promise<T> {
    const turn = this.line;
    let end!: () => void;
    const ended = new Promise<void>((resolve) => (end = resolve));
    this.line = turn.then(() => ended);

    let timer: NodeJS.Timeout | undefined;
    const tooLong = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('the invoices before this one took too long')),
        STORAGE_CONFIG.invoiceTurnWaitMs,
      );
    });
    try {
      await Promise.race([turn, tooLong]).finally(() => clearTimeout(timer));
      return await attempt();
    } finally {
      end();
    }
  }
}
