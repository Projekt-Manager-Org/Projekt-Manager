import { format, parseISO } from 'date-fns';
import { tz } from '@date-fns/tz';
import { LOCALE } from '@/config/localeConfig';
import { STRINGS } from '@/config/strings';

// The *DE timestamp formatters claim German formatting, which by
// convention includes Berlin wall-clock time. Binding the zone here means a
// process running on a UTC host (CI, default cloud VM) still renders
// the audit log / badge tooltips in the timezone users expect, rather
// than silently inheriting the host TZ.
// `tz` computes the wall clock in the zone itself; the host's DST gaps
// cannot shift it (#1188).
export const inBerlin = tz('Europe/Berlin');

/**
 * Format a `Date` as YYYY-MM-DD using its LOCAL components.
 *
 * `toISOString().slice(0, 10)` is wrong for this purpose: it emits the
 * UTC date, which under a non-UTC server timezone shifts a `date`-typed
 * row read by node-postgres — pg returns `2026-07-01` as `Date(2026-07-01
 * 00:00 local)`, then UTC slicing yields `2026-06-30` for any TZ east
 * of UTC. Use the local components so the formatted string matches the
 * date the JS `Date` actually represents.
 */
export function formatDateOnly(d: Date): string {
  const y = String(d.getFullYear()).padStart(4, '0');
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}

/**
 * The `YYYY-MM-DD` calendar date in Germany (Berlin) at `instant` —
 * the date an invoice is issued on, whatever the host's timezone.
 */
export function calendarDateDE(instant: Date): string {
  return format(instant, 'yyyy-MM-dd', { in: inBerlin });
}

/**
 * Format an ISO timestamp to its German DD.MM.YYYY date in Berlin.
 * Calendar dates take `formatCalendarDateDE`.
 */
export function formatDateDE(isoDate: string): string {
  return format(parseISO(isoDate), 'dd.MM.yyyy', { in: inBerlin, locale: LOCALE.dateFns });
}

/**
 * Format an ISO timestamp to German `DD.MM.YYYY HH:mm` — used by the
 * audit log / Aktivität view (spec ui/workflow-views.md §8.4.1,
 * ui/management.md §8.13).
 */
export function formatDateTimeDE(isoDate: string): string {
  return format(parseISO(isoDate), 'dd.MM.yyyy HH:mm', { in: inBerlin, locale: LOCALE.dateFns });
}

/** Format an ISO timestamp to German `HH:mm`. */
export function formatTimeDE(isoDate: string): string {
  return format(parseISO(isoDate), 'HH:mm', { in: inBerlin });
}

/** Format an ISO timestamp to German `DD.MM.YYYY, HH:mm`, as beside a name. */
export function formatMessageTimeDE(isoDate: string): string {
  return format(parseISO(isoDate), 'dd.MM.yyyy, HH:mm', { in: inBerlin, locale: LOCALE.dateFns });
}

/**
 * Format an ISO timestamp for the backup-freshness badge tooltip:
 * `HH:mm EEE dd.MM.yyyy` — e.g. `14:00 So. 26.04.2026`.
 *
 * Distinct from `formatDateTimeDE` (audit log) because the badge surface
 * is a glanceable status cue, not a chronological log entry: the
 * weekday abbreviation in front lets the operator tell "yesterday" from
 * "Saturday last week" at a glance without subtracting dates.
 */
export function formatBackupTimestampDE(isoDate: string): string {
  return format(parseISO(isoDate), 'HH:mm EEE dd.MM.yyyy', {
    in: inBerlin,
    locale: LOCALE.dateFns,
  });
}

// Calendar dates (`YYYY-MM-DD`) carry no zone, so they are formatted
// from their local components: a Berlin conversion of local midnight
// shifts them a day back on any host east of Berlin.
function formatCalendarDate(isoDate: string, pattern: string): string {
  return format(parseISO(isoDate), pattern, { locale: LOCALE.dateFns });
}

/**
 * Format a `YYYY-MM-DD` calendar date to German DD.MM.YYYY format.
 */
export function formatCalendarDateDE(isoDate: string): string {
  return formatCalendarDate(isoDate, 'dd.MM.yyyy');
}

/** Format a `YYYY-MM-DD` calendar date to German DD.MM., where the year is clear. */
export function formatShortDateDE(isoDate: string): string {
  return formatCalendarDate(isoDate, 'dd.MM.');
}

/**
 * Format a range of `YYYY-MM-DD` calendar dates for display. Uses short
 * format for start if same year.
 */
export function formatDateRange(start?: string, end?: string): string {
  if (!start && !end) return STRINGS.projects.noDate;
  if (start && !end) return formatCalendarDateDE(start);
  if (start && end) {
    if (parseISO(start).getFullYear() === parseISO(end).getFullYear()) {
      return `${formatShortDateDE(start)} – ${formatCalendarDateDE(end)}`;
    }
    return `${formatCalendarDateDE(start)} – ${formatCalendarDateDE(end)}`;
  }
  return STRINGS.projects.noDate;
}

/**
 * Format a currency value in German locale. `null` and `undefined`
 * return an em-dash placeholder rather than falling through to
 * `Intl.NumberFormat.format(null)`, which would render a falsified
 * "0,00 €" and mislead the user — see consolidation review D F-8.
 * Callers should also gate the surrounding DOM on a real number
 * (belt-and-braces), but the return value here guarantees no zero
 * leaks through the format path even if the gate is missed.
 */
export function formatCurrencyDE(
  value: number | null | undefined,
  maximumFractionDigits = 2,
): string {
  if (value == null) return '\u2014';
  return new Intl.NumberFormat(LOCALE.intlLocale, {
    style: 'currency',
    currency: LOCALE.currency,
    maximumFractionDigits,
  }).format(value);
}
