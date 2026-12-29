/**
 * Uploads share one connection: started all at once, each takes as long as all
 * of them together, and its URLs can expire before its transfer starts (#1552).
 */

const MAX_PARALLEL_UPLOADS = 2;

let running = 0;
/** Each starts one waiting upload; the oldest comes first. */
const waiting: (() => void)[] = [];

/** Waits until fewer than the maximum run; returns what ends the turn, once. */
export async function takeTurn(): Promise<() => void> {
  if (running < MAX_PARALLEL_UPLOADS) running += 1;
  else await new Promise<void>((start) => waiting.push(start));
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    const startNext = waiting.shift();
    // The next one takes over this turn, so the count stays.
    if (startNext) startNext();
    else running -= 1;
  };
}
