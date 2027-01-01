import { differenceInBusinessDays, differenceInCalendarDays, parseISO } from 'date-fns';
import { STRINGS } from '@/config/strings';
import { STATE_CONFIG_MAP } from '@/config/stateConfig';
import { formatShortDateDE } from './dateFormat';
import type { Project } from './types';

/** Why the project is late (docs/spec/index.md §3), or null while it is not. */
export function getLateReason(project: Project, now: Date = new Date()): string | null {
  const { late } = STATE_CONFIG_MAP[project.status];
  const { plannedStart, plannedEnd } = project;
  // Calendar dates carry no zone: parseISO reads them as local days, `new Date` as UTC.
  const hasPassed = (day: string) => differenceInCalendarDays(now, parseISO(day)) > 0;

  if (late === undefined) return null;
  if (late === 'afterPlannedStart') {
    if (!plannedStart) return STRINGS.late.noStart;
    return hasPassed(plannedStart) ? STRINGS.late.startWas(formatShortDateDE(plannedStart)) : null;
  }
  if (late === 'afterPlannedEnd') {
    if (!plannedEnd || !hasPassed(plannedEnd)) return null;
    return STRINGS.late.endWas(formatShortDateDE(plannedEnd));
  }

  const entered = parseISO(project.statusChangedAt);
  const daysInState = differenceInCalendarDays(now, entered);
  const isLate =
    'weekdays' in late
      ? differenceInBusinessDays(now, entered) >= late.weekdays
      : daysInState >= late.calendarDays;
  return isLate ? STRINGS.late.sinceNDays(daysInState) : null;
}
