/**
 * What a lost connection means to the uploads (AC-968): which answers of the
 * app count as one, and the wait until the app can be reached again.
 */

import { isConnectionLost, type ApiResult } from '@/api/client';
import { useAuthStore } from './authStore';
import { ConnectionLostError, failWhenStalled } from './uploadStall';

const ASK_AGAIN_AFTER_MS = 3_000;

/** One request of an upload to the app. Rejects with `ConnectionLostError` without an answer. */
export async function askApp<T>(
  signal: AbortSignal,
  send: (signal: AbortSignal) => Promise<ApiResult<T>>,
): Promise<ApiResult<T>> {
  const result = await failWhenStalled(signal, send);
  if (!result.ok && isConnectionLost(result)) throw new ConnectionLostError();
  return result;
}

let wait: Promise<boolean> | undefined;

/**
 * Waits until the app answers; resolves to whether it was gone. Uploads that
 * break off together share one wait.
 */
export function untilAppAnswers(): Promise<boolean> {
  wait ??= askUntilAnswered().finally(() => {
    wait = undefined;
  });
  return wait;
}

const userId = () => useAuthStore.getState().authUser?.id;
const pause = () => new Promise((resolve) => setTimeout(resolve, ASK_AGAIN_AFTER_MS));

/** Asks by the session check, which also handles a session that ended meanwhile. */
async function askUntilAnswered(): Promise<boolean> {
  const user = userId();
  const startedAt = Date.now();
  // Signing out ends the uploads, and with them the wait.
  while (userId() === user && (await useAuthStore.getState().checkSession()) === 'no-answer') {
    await pause();
  }
  // Without a signal a question need not fail; its answer may only come late.
  const wasGone = Date.now() - startedAt >= ASK_AGAIN_AFTER_MS;
  // The app was there all along: an upload that always breaks off must not start over at once.
  if (!wasGone) await pause();
  return wasGone;
}
