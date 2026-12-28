import { addDays, set } from 'date-fns';
import { inBerlin } from './dateFormat';

/**
 * When a session that starts at `signedInAt` ends: the next `hour` o'clock
 * in Germany (AC-39). Set hour and day in the zone, not by adding 24 hours:
 * the days the clocks change are 23 or 25 hours long.
 */
export function sessionEndAfter(signedInAt: Date, hour: number): Date {
  const sameDay = set(
    signedInAt,
    { hours: hour, minutes: 0, seconds: 0, milliseconds: 0 },
    { in: inBerlin },
  );
  const end = sameDay > signedInAt ? sameDay : addDays(sameDay, 1);
  return new Date(end.getTime());
}

/**
 * Determine whether a session has expired.
 *
 * A session is expired when the current time is past `expiresAt`.
 *
 * @param session - object with an ISO 8601 `expiresAt` datetime string
 * @returns `true` if the session is expired, `false` if still valid
 */
export function isSessionExpired(session: { expiresAt: string }): boolean {
  return new Date(session.expiresAt).getTime() < Date.now();
}
