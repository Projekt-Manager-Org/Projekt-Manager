/**
 * A connection can hang without an error. An upload on one would never end and
 * hold back the waiting ones, so it counts as lost after 30 s without progress (AC-917).
 */

import { STRINGS } from '@/config/strings';

/**
 * Counted in steps: while a phone sleeps no timer runs, but the transfer may go
 * on. On waking, the overdue timer runs before the news of the transfer, so a
 * single timer would end an upload that is fine.
 */
const STEP_MS = 10_000;
const STEPS_UNTIL_STALLED = 3;

/** Neither the app nor object storage said anything to a request; the message is for the user. */
export class ConnectionLostError extends Error {
  override name = 'ConnectionLostError';

  constructor(message: string = STRINGS.errors.networkError) {
    super(message);
  }
}

/**
 * Runs one request of an upload. Rejects with `ConnectionLostError` and aborts
 * the request once it neither ends nor calls `onProgress` for 30 s; `signal`
 * aborts it too.
 */
export function failWhenStalled<T>(
  signal: AbortSignal,
  send: (signal: AbortSignal, onProgress: () => void) => Promise<T>,
): Promise<T> {
  const request = new AbortController();
  const abort = () => request.abort();
  signal.addEventListener('abort', abort);
  let timer: ReturnType<typeof setTimeout> | undefined;

  return new Promise<T>((resolve, reject) => {
    const wait = (stepsLeft: number): void => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (stepsLeft > 1) {
          wait(stepsLeft - 1);
          return;
        }
        reject(new ConnectionLostError());
        abort();
      }, STEP_MS);
    };
    const onProgress = () => wait(STEPS_UNTIL_STALLED);
    onProgress();
    send(request.signal, onProgress).then(resolve, reject);
  }).finally(() => {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  });
}
