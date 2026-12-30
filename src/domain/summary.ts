import { STATE_CONFIG_MAP } from '@/config/stateConfig';
import type { WorkflowState } from '@/config/stateConfig';
import type { Project, SummaryData } from './types';
import { isBufferAged } from './aging';

/**
 * Whether the project still needs planned dates and has none (AC-924).
 * From Abnahme on the work is done, so there is nothing left to schedule.
 */
export function lacksDates(project: Project): boolean {
  const workPending = STATE_CONFIG_MAP[project.status].order < STATE_CONFIG_MAP.abnahme.order;
  return workPending && !project.plannedStart && !project.plannedEnd;
}

export function computeSummary(projects: Project[], now: Date = new Date()): SummaryData {
  const agedBufferMap = new Map<WorkflowState, number>();
  let projectsWithoutDates = 0;

  for (const project of projects) {
    const config = STATE_CONFIG_MAP[project.status];

    if (config.type === 'buffer' && isBufferAged(project.status, project.statusChangedAt, now)) {
      agedBufferMap.set(project.status, (agedBufferMap.get(project.status) ?? 0) + 1);
    }

    if (lacksDates(project)) {
      projectsWithoutDates++;
    }
  }

  const agedBufferCounts = Array.from(agedBufferMap.entries()).map(([state, count]) => ({
    state,
    count,
    thresholdDays: STATE_CONFIG_MAP[state].agingThresholdDays!,
  }));

  return { agedBufferCounts, projectsWithoutDates };
}
