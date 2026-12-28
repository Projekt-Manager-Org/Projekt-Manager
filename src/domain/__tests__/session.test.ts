import { describe, expect, it } from 'vitest';
import { sessionEndAfter } from '@/domain/session';
import { useTimezone } from '@/test/timezone';

// The app container runs on UTC; the end is German wall-clock time.
describe('#1528: a session ends at the next 03:00 in Germany', () => {
  useTimezone('UTC');

  it.each([
    ['a winter morning', '2026-01-15T08:05:00+01:00', '2026-01-16T03:00:00+01:00'],
    ['a summer morning', '2026-07-15T08:05:00+02:00', '2026-07-16T03:00:00+02:00'],
    // Still the previous day in UTC.
    ['after midnight', '2026-07-16T00:30:00+02:00', '2026-07-16T03:00:00+02:00'],
    ['just before the end', '2026-07-16T02:59:59+02:00', '2026-07-16T03:00:00+02:00'],
    ['exactly at the end', '2026-07-16T03:00:00+02:00', '2026-07-17T03:00:00+02:00'],
    ['the day before summer time starts', '2026-03-28T08:05:00+01:00', '2026-03-29T03:00:00+02:00'],
    ['the day before summer time ends', '2026-10-24T08:05:00+02:00', '2026-10-25T03:00:00+01:00'],
    ['the last day of a year', '2026-12-31T08:05:00+01:00', '2027-01-01T03:00:00+01:00'],
  ])('signing in: %s', (_when, signedInAt, endsAt) => {
    expect(sessionEndAfter(new Date(signedInAt), 3).toISOString()).toBe(
      new Date(endsAt).toISOString(),
    );
  });
});
