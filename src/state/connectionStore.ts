/**
 * Whether the open page has lost the server (AC-969). Only `src/sse/client.ts`,
 * which hears the server's signs of life, sets it.
 */

import { create } from 'zustand';

interface ConnectionState {
  /** The last sign of life before the loss; `null` once the page has caught up again. */
  lostSince: number | null;
}

export const useConnectionStore = create<ConnectionState>(() => ({ lostSince: null }));
