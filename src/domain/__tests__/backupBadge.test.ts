/**
 * Backup badge: condition → state, one case per row of the ui/index.md
 * §8.1.2 badge table (AC-612). State → label and colour lives in
 * `src/ui/layout/__tests__/BackupBadge.test.tsx`.
 */

import { describe, it, expect } from 'vitest';
import {
  deriveBadgeState,
  type BackupBadgeState,
  type BackupStatus,
  type BadgeThresholds,
} from '../backupBadge.js';

const THRESHOLDS: BadgeThresholds = {
  backupAmberDays: 2,
  backupRedDays: 4,
  drillAmberDays: 14,
  drillRedDays: 30,
};

const NOW = new Date('2026-04-17T12:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

/** `n` full days before NOW, less `ms`. */
const daysAgo = (n: number, ms = 0): string =>
  new Date(NOW.getTime() - n * DAY_MS + ms).toISOString();

const HEALTHY: BackupStatus = {
  lastBackupOk: true,
  lastBackupAt: daysAgo(0),
  lastDrillAt: daysAgo(0),
  lastDrillOk: true,
  updatedAt: daysAgo(0),
};

const derive = (status: BackupStatus | undefined) => deriveBadgeState(status, NOW, THRESHOLDS);

/** The state a status earns: its kind, reason, and the last run's time. */
const state = (kindAndReason: string, status: BackupStatus): BackupBadgeState => {
  const [kind, reason] = kindAndReason.split(' ');
  return {
    kind,
    ...(reason !== undefined && { reason }),
    lastBackupAt: status.lastBackupAt,
  } as BackupBadgeState;
};

// The badge table from its second row on, in order: state, condition.
const ROWS: ReadonlyArray<[string, Partial<BackupStatus>]> = [
  ['red backup-never-run', { lastBackupOk: false, lastBackupAt: undefined }],
  ['red last-run-failed', { lastBackupOk: false, lastBackupAt: daysAgo(0) }],
  ['red drill-failed', { lastDrillOk: false, lastDrillAt: daysAgo(0) }],
  ['red drill-never-run', { lastDrillOk: null, lastDrillAt: undefined }],
  ['red backup-stale', { lastBackupAt: daysAgo(5) }],
  ['red drill-expired', { lastDrillAt: daysAgo(31) }],
  ['amber mirror-failed', { mirrorError: 'AccessDenied' }],
  ['amber backup-aging', { lastBackupAt: daysAgo(3) }],
  ['amber drill-stale', { lastDrillAt: daysAgo(15) }],
  ['green', {}],
];

describe('AC-612: the badge takes the first row of the badge table that holds', () => {
  it('unknown, when there is no status', () => {
    expect(derive(undefined)).toEqual({ kind: 'unknown', label: 'Status unbekannt' });
  });

  it.each(ROWS)('%s, alone and with every row below it holding too', (expected, condition) => {
    const alone = { ...HEALTHY, ...condition };
    expect(derive(alone)).toEqual(state(expected, alone));

    const below = ROWS.slice(ROWS.findIndex(([row]) => row === expected)).reverse();
    const all = below.reduce((status, [, c]) => ({ ...status, ...c }), HEALTHY);
    expect(derive(all)).toEqual(state(expected, all));
  });

  // A limit is passed by the first full day beyond it, not by reaching it.
  it.each<[string, Partial<BackupStatus>]>([
    ['amber backup-aging', { lastBackupAt: daysAgo(5, 1) }],
    ['amber drill-stale', { lastDrillAt: daysAgo(31, 1) }],
    ['green', { lastBackupAt: daysAgo(3, 1) }],
    ['green', { lastDrillAt: daysAgo(15, 1) }],
  ])('%s, a moment before %o passes its limit', (expected, condition) => {
    const status = { ...HEALTHY, ...condition };
    expect(derive(status)).toEqual(state(expected, status));
  });

  it('red drill-expired, when a passed drill has no time', () => {
    const status = { ...HEALTHY, lastDrillAt: undefined };
    expect(derive(status)).toEqual(state('red drill-expired', status));
  });
});
