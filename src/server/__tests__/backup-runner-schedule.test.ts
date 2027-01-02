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

/** Not the schedule in use: that is configurable, and no test should pin it. */
const SCHEDULE = ['30 7,19 * * 1', '0 12 * * 0'];

let jobs: Cron[] = [];

function buildJobs() {
  const handlers = {
    backupHandler: vi.fn<() => Promise<number>>().mockResolvedValue(0),
    drillHandler: vi.fn<() => Promise<number>>().mockResolvedValue(0),
  };
  jobs = buildScheduleJobs(handlers, SCHEDULE);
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

  it('starts at every time of the schedule, in Berlin time', () => {
    // Around the change to summer time, on Sun 2026-03-29.
    const before = new Date('2026-03-22T12:00:00+01:00');
    const after = new Date('2026-03-31T00:00:00+02:00');

    const runs = buildJobs().jobs.flatMap((job) =>
      job
        .nextRuns(50, before)
        .filter((run) => run < after)
        .map((run) => run.toISOString()),
    );

    expect(runs.sort()).toEqual(
      [
        '2026-03-23T07:30:00+01:00',
        '2026-03-23T19:30:00+01:00',
        '2026-03-29T12:00:00+02:00',
        '2026-03-30T07:30:00+02:00',
        '2026-03-30T19:30:00+02:00',
      ].map((time) => new Date(time).toISOString()),
    );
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
