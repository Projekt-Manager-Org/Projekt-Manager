/**
 * Unit tests for the croner schedule wiring in `backup-runner.ts`
 * (#199 — replaces dcron + `scripts/backup/crontab`).
 *
 * Does NOT cover the actual backup pipeline — that lives in
 * `backup.test.ts` / `backup-drill.test.ts` / the CI smoke job.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Cron } from 'croner';
import { buildScheduleJobs } from '../backup-runner.js';
import { useTimezone } from '../../test/timezone.js';

let jobs: Cron[] = [];

function buildJobs() {
  const handlers = {
    backupHandler: vi.fn<() => Promise<number>>().mockResolvedValue(0),
    drillHandler: vi.fn<() => Promise<number>>().mockResolvedValue(0),
  };
  jobs = buildScheduleJobs(handlers);
  return { handlers, jobs };
}

// Running jobs keep real timers alive; stop them even when a test fails.
afterEach(() => {
  for (const job of jobs) job.stop();
  jobs = [];
});

describe('AC-616: the runner starts each backup at its scheduled time, and its drill after it', () => {
  // A host zone far from Berlin: a job that ignores the schedule's zone
  // runs hours off.
  useTimezone('America/New_York');

  it('backups at 09, 12, 15, 18, 21 on weekdays and 12 at weekends, Berlin time', () => {
    // The schedule of docs/ops/backup/overview.md, over Mon 2026-06-01 to
    // Sun 2026-06-07 (CEST, UTC+2).
    const days = ['01', '02', '03', '04', '05', '06', '07'].map((d) => `2026-06-${d}`);
    const scheduled = days
      .flatMap((day, i) =>
        (i < 5 ? ['09', '12', '15', '18', '21'] : ['12']).map((hour) =>
          new Date(`${day}T${hour}:00:00+02:00`).toISOString(),
        ),
      )
      .sort();
    const before = new Date('2026-05-31T23:59:00+02:00');
    const after = new Date('2026-06-08T00:00:00+02:00');

    const runs = buildJobs().jobs.flatMap((job) =>
      job
        .nextRuns(50, before)
        .filter((run) => run < after)
        .map((run) => run.toISOString()),
    );

    expect(runs.sort()).toEqual(scheduled);
  });

  it.each([
    ['succeeded', 0],
    ['failed', 1],
  ])('every job runs a backup, then a drill once the backup has %s', async (_, exitCode) => {
    const { handlers, jobs } = buildJobs();
    for (const job of jobs) {
      handlers.drillHandler.mockClear();
      let endBackup!: (exitCode: number) => void;
      handlers.backupHandler.mockReturnValue(new Promise((resolve) => (endBackup = resolve)));

      const ticked = job.trigger();
      await vi.waitFor(() => expect(handlers.backupHandler).toHaveBeenCalled());
      expect(handlers.drillHandler, job.name).not.toHaveBeenCalled();

      endBackup(exitCode);
      await ticked;
      expect(handlers.drillHandler, job.name).toHaveBeenCalledTimes(1);
      handlers.backupHandler.mockClear();
    }
  });
});

describe('buildScheduleJobs', () => {
  it('registers the jobs under the names the startup log reports', () => {
    // docs/ops/backup/setup.md tells the operator to look for these names.
    expect(buildJobs().jobs.map((j) => j.name)).toEqual(['backup-weekday', 'backup-weekend']);
  });
});
