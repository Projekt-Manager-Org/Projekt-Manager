import { STATE_CONFIG_MAP } from '@/config/stateConfig';
import type { Project } from './types';

/**
 * Whether the project still needs planned dates and has none (AC-924).
 * From Abnahme on the work is done, so there is nothing left to schedule.
 */
export function lacksDates(project: Project): boolean {
  const workPending = STATE_CONFIG_MAP[project.status].order < STATE_CONFIG_MAP.abnahme.order;
  return workPending && !project.plannedStart && !project.plannedEnd;
}
