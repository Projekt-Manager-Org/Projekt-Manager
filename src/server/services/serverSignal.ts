/**
 * The signal `server` (AC-970): the app and its database answer through the
 * proxy, under the name the users open. Sent from the backup container,
 * because an app that is down cannot ask itself.
 */

import { Cron } from 'croner';
import { z } from 'zod';
import type { Env } from '../config/env.js';
import { featureStatus } from '../config/features.js';
import { formatErrorChain } from '../format-error-chain.js';
import { logger } from '../logger.js';
import { createSignalSender, type SendSignal } from './alarmSignal.js';

/** Change it together with the check in the service (docs/ops/outside-alarm.md § 2). */
const SIGNAL_SCHEDULE = '*/30 * * * *';

/**
 * Longer than the app waits for an object storage that does not answer
 * (`STORAGE_CONFIG.requestTimeoutMs`): only then does it report on the database.
 */
export const HEALTH_LIMIT_MS = 45_000;

/**
 * Not the status code: it is 503 too when only the object storage is gone,
 * and the app stays usable then.
 */
const databaseWorks = z.object({ checks: z.object({ db: z.literal('ok') }) });

/** Sends the signal on its schedule, until the process ends. */
export function startServerSignal(env: Env): void {
  const alarm = featureStatus(env, 'alarm');
  if (!alarm.enabled) {
    logger.info({ reason: alarm.reason }, 'alarm-disabled');
    return;
  }
  const sendSignal = createSignalSender(env);
  new Cron(
    SIGNAL_SCHEDULE,
    // UTC: in the container's zone, croner skips the hour that comes twice in October.
    { name: 'server-signal', timezone: 'UTC', protect: true, mode: '5-part' },
    () => reportServer(`https://${env.DOMAIN}/api/health`, sendSignal),
  );
}

export async function reportServer(
  healthUrl: string,
  sendSignal: SendSignal,
  limitMs = HEALTH_LIMIT_MS,
): Promise<void> {
  const problem = await healthProblem(healthUrl, limitMs);
  if (problem === undefined) await sendSignal('server');
  else logger.warn({ error_message: problem }, 'server-signal-withheld');
}

async function healthProblem(healthUrl: string, limitMs: number): Promise<string | undefined> {
  try {
    const response = await fetch(healthUrl, { signal: AbortSignal.timeout(limitMs) });
    // The proxy answers without JSON while the app is down.
    const body: unknown = await response.json().catch(() => undefined);
    if (databaseWorks.safeParse(body).success) return undefined;
    return `the health check answered ${response.status} and not that the database works`;
  } catch (err) {
    return formatErrorChain(err);
  }
}
