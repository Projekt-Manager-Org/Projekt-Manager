/** The retention run (verification.md §15.23). */

import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { getDb, startApp, stopApp } from '../../test/api-helpers.js';
import { AUDIT_RETENTION } from '../../config/auditRetention.js';
import { withAuditLogRemoval } from '../db/auditLogRemoval.js';
import { auditLog } from '../db/schema.js';
import { runAuditRetentionCleanup } from '../services/audit-retention.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-05-03T12:00:00.000Z');

beforeAll(() => startApp());
afterAll(stopApp);
beforeEach(async () => {
  await withAuditLogRemoval(getDb(), (tx) => tx.delete(auditLog));
});

async function entryAgedDays(days: number): Promise<string> {
  const [row] = await getDb()
    .insert(auditLog)
    .values({
      createdAt: new Date(NOW.getTime() - days * DAY_MS),
      actorKind: 'system',
      actorReason: 'retention-fixture',
      entityType: 'user',
      entityId: '00000000-0000-4000-8000-000000000001',
      action: 'create',
      payload: {},
    })
    .returning({ id: auditLog.id });
  return row!.id;
}

async function run() {
  const logger = { info: vi.fn(), error: vi.fn() };
  const { windowDays } = AUDIT_RETENTION;
  await runAuditRetentionCleanup({ db: getDb(), logger, windowDays, now: NOW });
  const left = await getDb().select({ id: auditLog.id }).from(auditLog);
  return { logger, left: left.map((row) => row.id).sort() };
}

const line = (removed: number) => [
  {
    event: 'audit-retention-cleanup',
    window_days: 90,
    removed_count: removed,
    ran_at: NOW.toISOString(),
  },
  'audit-retention-cleanup',
];

it('AC-632, AC-633: entries older than 90 days go, no entry records it, one line reports it', async () => {
  await entryAgedDays(365);
  await entryAgedDays(90.01);
  const kept = [await entryAgedDays(89.99), await entryAgedDays(0)].sort();

  const { logger, left } = await run();

  expect(left).toEqual(kept);
  expect(logger.info.mock.calls).toEqual([line(2)]);
  expect(logger.error).not.toHaveBeenCalled();
});

it('AC-633: a run with nothing to remove is reported too', async () => {
  const kept = await entryAgedDays(1);

  const { logger, left } = await run();

  expect(left).toEqual([kept]);
  expect(logger.info.mock.calls).toEqual([line(0)]);
});
