/**
 * Signals to the alarm service outside the server (#419, ARCHITECTURE.md
 * § Design Decisions, "Outside alarm"). A signal says that its part works, and
 * holds nothing but its name. One that stays out is the alarm.
 */

import { featureStatus } from '../config/features.js';
import type { Env } from '../config/env.js';
import { formatErrorChain, sanitizeErrorMessage } from '../format-error-chain.js';
import { logger } from '../logger.js';

/** The checks in the service, by their slug (docs/ops/outside-alarm.md). */
export type Signal = 'server' | 'backup';

/** Ends within a minute and never throws (AC-972): an undelivered signal is logged. */
export type SendSignal = (signal: Signal) => Promise<void>;

/** Together below a minute. The service takes 5 requests a minute for a signal. */
export const SEND_LIMITS = { attempts: 3, timeoutMs: 10_000, pauseMs: 2_000 };

/** Enough to recognize an answer, without a whole error page in the log. */
const LOGGED_ANSWER_CHARS = 200;

/** Without `ALARM_PING_URL`, the signals go nowhere. */
export function createSignalSender(
  env: Pick<Env, 'ALARM_PING_URL'>,
  limits = SEND_LIMITS,
): SendSignal {
  if (!featureStatus(env, 'alarm').enabled) return async () => {};
  const baseUrl = env.ALARM_PING_URL as string;
  const pingKey = baseUrl.slice(baseUrl.lastIndexOf('/') + 1);

  return async (signal) => {
    const url = `${baseUrl}/${signal}`;
    let result = await request(url, limits.timeoutMs);
    for (let attempt = 1; result.retry && attempt < limits.attempts; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, limits.pauseMs));
      result = await request(url, limits.timeoutMs);
    }
    if (result.problem === undefined) return;
    // Cut after the key is out, or half of it could stay.
    const problem = sanitizeErrorMessage(result.problem, [pingKey]).slice(0, LOGGED_ANSWER_CHARS);
    logger.error({ error_message: `${signal}: ${problem}` }, 'alarm-signal-failed');
  };
}

/** `problem` is undefined once the service has taken the signal. */
async function request(
  url: string,
  timeoutMs: number,
): Promise<{ problem?: string; retry: boolean }> {
  try {
    const response = await fetch(url, {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = (await response.text()).trim();
    // The status alone proves nothing: to an address it does not know, the
    // service can answer `200 OK (not found)`.
    if (response.status === 200 && body === 'OK') return { retry: false };
    return {
      problem: `${response.status} ${body}`.trim(),
      retry: response.status >= 500,
    };
  } catch (err) {
    return { problem: formatErrorChain(err), retry: true };
  }
}
