/**
 * Unit tests for the croner schedule wiring in `backup-runner.ts`
 * (#199 — replaces dcron + `scripts/backup/crontab`).
 *
 * Does NOT cover the actual backup pipeline — that lives in
 * `backup.test.ts` / `backup-drill.test.ts` / the CI smoke job.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Cron } from 'croner';
import { buildScheduleJob } from '../backup-runner.js';
import { useTimezone } from '../../test/timezone.js';

let job: Cron | undefined;

function buildJob() {
  const handlers = {
    backupHandler: vi.fn<() => Promise<number>>().mockResolvedValue(0),
    drillHandler: vi.fn<() => Promise<number>>().mockResolvedValue(0),
  };
  job = buildScheduleJob(handlers);
  return { handlers, job };
}

// A running job keeps a real timer alive; stop it even when a test fails.
afterEach(() => job?.stop());

describe('AC-616: the runner starts each backup at its scheduled time, and its drill after it', () => {
  // A host zone far from Berlin: a job that ignores the schedule's zone
  // runs hours off.
  useTimezone('America/New_York');

  it('backups every hour from 06 to 23, weekends included, Berlin time', () => {
    // The schedule of docs/ops/backup/overview.md, over Fri 2026-06-05 to
    // Mon 2026-06-08 (CEST, UTC+2).
    const hours = Array.from({ length: 18 }, (_, i) => String(i + 6).padStart(2, '0'));
    const scheduled = ['05', '06', '07', '08'].flatMap((day) =>
      hours.map((hour) => new Date(`2026-06-${day}T${hour}:00:00+02:00`).toISOString()),
    );
    const before = new Date('2026-06-04T23:59:00+02:00');

    const runs = buildJob().job.nextRuns(scheduled.length, before);

    expect(runs.map((run) => run.toISOString())).toEqual(scheduled);
  });

  it.each([
    ['succeeded', 0],
    ['failed', 1],
  ])('runs a backup, then a drill once the backup has %s', async (_, exitCode) => {
    const { handlers, job } = buildJob();
    let endBackup!: (exitCode: number) => void;
    handlers.backupHandler.mockReturnValue(new Promise((resolve) => (endBackup = resolve)));

    const ticked = job.trigger();
    await vi.waitFor(() => expect(handlers.backupHandler).toHaveBeenCalled());
    expect(handlers.drillHandler).not.toHaveBeenCalled();

    endBackup(exitCode);
    await ticked;
    expect(handlers.drillHandler).toHaveBeenCalledTimes(1);
  });
});

describe('buildScheduleJob', () => {
  it('registers the job under the name the startup log reports', () => {
    // The CI smoke (.github/actions/build-scan-smoke) looks for this name.
    expect(buildJob().job.name).toBe('backup');
  });
});
