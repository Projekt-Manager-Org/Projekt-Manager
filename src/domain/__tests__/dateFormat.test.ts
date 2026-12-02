import { describe, it, expect } from 'vitest';
import { useTimezone } from '@/test/timezone';
import {
  formatBackupTimestampDE,
  formatDateOnly,
  formatCalendarDateDE,
  formatDateRange,
  formatDateDE,
  formatDateTimeDE,
} from '../dateFormat';

// Z-suffixed inputs anchor the assertion to a single moment in time;
// the timestamp formatters bind to Europe/Berlin, so the expected wall
// clock is the same regardless of the runner's TZ (local dev on Berlin,
// CI on UTC, any future runner elsewhere).
describe('formatBackupTimestampDE', () => {
  it('formats as HH:mm EEE dd.MM.yyyy with German weekday', () => {
    // 2026-04-26T12:00Z → 14:00 Berlin (CEST, UTC+2), Sunday.
    expect(formatBackupTimestampDE('2026-04-26T12:00:00Z')).toBe('14:00 So. 26.04.2026');
  });

  it('uses the correct German weekday abbreviation for a weekday run', () => {
    // 2026-04-22T07:30Z → 09:30 Berlin (CEST), Wednesday — guards
    // against a regression that hardcodes one weekday or off-by-ones
    // the day index.
    expect(formatBackupTimestampDE('2026-04-22T07:30:00Z')).toBe('09:30 Mi. 22.04.2026');
  });

  it('zero-pads hour, minute, day, and month', () => {
    // 2026-01-05T02:07Z → 03:07 Berlin (CET, UTC+1 in winter), Monday.
    // Exercises the winter-vs-summer offset branch too.
    expect(formatBackupTimestampDE('2026-01-05T02:07:00Z')).toBe('03:07 Mo. 05.01.2026');
  });
});

describe('formatDateTimeDE', () => {
  it('formats UTC instants in Europe/Berlin wall clock (summer, UTC+2)', () => {
    // 2026-05-28T12:30Z → 14:30 CEST. Pins the audit-log/Aktivität
    // contract: the rendered timestamp must be Berlin time, not host
    // time — otherwise a node process on a UTC host (CI, default
    // cloud VM) would silently render the wrong wall clock.
    expect(formatDateTimeDE('2026-05-28T12:30:00Z')).toBe('28.05.2026 14:30');
  });

  it('formats UTC instants in Europe/Berlin wall clock (winter, UTC+1)', () => {
    // 2026-01-15T12:30Z → 13:30 CET.
    expect(formatDateTimeDE('2026-01-15T12:30:00Z')).toBe('15.01.2026 13:30');
  });
});

// #1188: Berlin's DST rules apply whatever the host's. A host whose DST
// dates differ from Berlin's (US: second Sunday of March) shows both: a
// fixed offset fails the Berlin transitions, and a Berlin wall clock that
// falls in the host's own gap must not shift with it.
describe('formatDateTimeDE across DST transitions', () => {
  useTimezone('America/New_York');

  it('skips the hour Berlin springs forward over', () => {
    // 2026-03-29: 02:00 CET → 03:00 CEST at 01:00Z.
    expect(formatDateTimeDE('2026-03-29T00:59:00Z')).toBe('29.03.2026 01:59');
    expect(formatDateTimeDE('2026-03-29T01:00:00Z')).toBe('29.03.2026 03:00');
  });

  it('repeats the hour Berlin falls back over', () => {
    // 2026-10-25: 03:00 CEST → 02:00 CET at 01:00Z.
    expect(formatDateTimeDE('2026-10-25T00:30:00Z')).toBe('25.10.2026 02:30');
    expect(formatDateTimeDE('2026-10-25T01:30:00Z')).toBe('25.10.2026 02:30');
  });

  it("keeps a Berlin wall clock that falls in the host's own DST gap", () => {
    // 2026-03-08T01:30Z is 02:30 CET; New York skips 02:00–03:00 that night.
    expect(formatDateTimeDE('2026-03-08T01:30:00Z')).toBe('08.03.2026 02:30');
  });
});

// #1188: the swapped call site keeps Berlin's calendar day. A host west of
// Berlin catches formatting in host time, which a Berlin host cannot.
describe('formatDateDE', () => {
  useTimezone('America/New_York');

  it('dates an instant past midnight in Berlin with the Berlin day', () => {
    // 2026-07-14T22:30Z is 00:30 CEST on 15 July; the UTC date is a day behind.
    expect(formatDateDE('2026-07-14T22:30:00Z')).toBe('15.07.2026');
  });
});

describe('formatDateOnly', () => {
  it('returns the local calendar date of the given Date instance', () => {
    // `new Date(2026, 6, 1)` always represents 2026-07-01 00:00 in the
    // local timezone, regardless of system TZ — so the local calendar
    // date is always 2026-07-01. The previously-used pattern
    // `d.toISOString().slice(0, 10)` returns the UTC date, which under
    // TZ east of UTC would yield 2026-06-30 here.
    expect(formatDateOnly(new Date(2026, 6, 1))).toBe('2026-07-01');
  });

  it('pads month and day to two digits', () => {
    expect(formatDateOnly(new Date(2026, 0, 5))).toBe('2026-01-05');
    expect(formatDateOnly(new Date(2026, 11, 31))).toBe('2026-12-31');
  });
});

// AC-468: dates in DD.MM.YYYY; a range within one calendar year shortens its start to DD.MM.
describe('calendar-date formatters', () => {
  // Planned and invoice dates are calendar dates with no zone. A runner
  // east of Berlin catches a formatter that shifts them through a zone
  // conversion, which a Berlin or UTC runner cannot see.
  useTimezone('Asia/Tokyo');

  it('formats a date as DD.MM.YYYY', () => {
    expect(formatCalendarDateDE('2026-04-09')).toBe('09.04.2026');
  });

  it('shortens the start of a range within one calendar year', () => {
    expect(formatDateRange('2026-04-14', '2026-05-02')).toBe('14.04. – 02.05.2026');
  });

  it('keeps the start year of a range across years', () => {
    expect(formatDateRange('2026-12-29', '2027-01-04')).toBe('29.12.2026 – 04.01.2027');
  });

  it('shows a start-only date in full', () => {
    expect(formatDateRange('2026-04-14')).toBe('14.04.2026');
  });

  it('shows "Kein Termin" without dates', () => {
    expect(formatDateRange()).toBe('Kein Termin');
  });
});
