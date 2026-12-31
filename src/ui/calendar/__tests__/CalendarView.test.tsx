/**
 * CalendarView — on which days the calendar shows a project, and the
 * counter of projects without dates (docs/spec/verification.md §15.1).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { eachDayOfInterval, format, parseISO } from 'date-fns';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import type { WorkflowState } from '@/config/stateConfig';
import type { Project } from '@/domain/types';
import { useProjectStore } from '@/state/projectStore';
import { CalendarView } from '@/ui/calendar/CalendarView';

function makeProject(id: string, overrides: Partial<Project>): Project {
  return {
    id,
    version: 1,
    number: id,
    title: `Projekt ${id}`,
    status: 'geplant',
    statusChangedAt: '2026-12-01T12:00:00Z',
    plannedStart: null,
    plannedEnd: null,
    customerId: 'c-1',
    customer: null,
    siteAddress: null,
    assignedWorkers: [],
    estimatedValue: null,
    notes: null,
    deleted: false,
    createdAt: '2026-12-01T12:00:00Z',
    updatedAt: '2026-12-01T12:00:00Z',
    createdBy: null,
    updatedBy: null,
    ...overrides,
  } as Project;
}

beforeEach(() => {
  // A Tuesday; December 2026 starts on one too.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 8, 12) });
  useProjectStore.setState(useProjectStore.getInitialState(), true);
});

afterEach(() => {
  vi.useRealTimers();
});

/** Renders the calendar and then loads the projects, as the app does. */
function renderCalendar(projects: Project[]): void {
  render(
    <MemoryRouter>
      <CalendarView />
    </MemoryRouter>,
  );
  act(() => useProjectStore.setState({ projects, loading: false }));
}

const DAY = 'calendar-day-';
/** A week row's days as ISO dates, from left to right. */
const daysOf = (row: Element) =>
  [...row.querySelectorAll<HTMLElement>(`[data-testid^="${DAY}"]`)].map((cell) =>
    cell.dataset.testid!.slice(DAY.length),
  );

/** The days a project's bars cover, from their left edge and width in sevenths of the row. */
function daysCovered(id: string): string[] {
  return screen.queryAllByTestId(`calendar-bar-${id}`).flatMap((bar) => {
    const columns = (value: string) => Math.round((parseFloat(value) / 100) * 7);
    const start = columns(bar.style.left);
    return daysOf(bar.parentElement!).slice(start, start + columns(bar.style.width));
  });
}

const datesBetween = (start: string, end: string) =>
  eachDayOfInterval({ start: parseISO(start), end: parseISO(end) }).map((d) =>
    format(d, 'yyyy-MM-dd'),
  );

describe('AC-455: a project with start and end is a bar spanning those dates', () => {
  const span = makeProject('span', { plannedStart: '2026-12-10', plannedEnd: '2026-12-23' });

  it('month view: across week rows', () => {
    renderCalendar([span]);
    expect(daysCovered('span')).toEqual(datesBetween('2026-12-10', '2026-12-23'));
  });

  it('week view: the part in each week', () => {
    renderCalendar([span]);
    fireEvent.click(screen.getByTestId('calendar-toggle-week'));
    expect(daysCovered('span')).toEqual(datesBetween('2026-12-10', '2026-12-13'));

    fireEvent.click(screen.getByTestId('calendar-next'));
    expect(daysCovered('span')).toEqual(datesBetween('2026-12-14', '2026-12-20'));
  });

  it('another month: after paging to it', () => {
    renderCalendar([
      makeProject('later', { plannedStart: '2027-01-12', plannedEnd: '2027-01-14' }),
    ]);
    expect(daysCovered('later')).toEqual([]);

    fireEvent.click(screen.getByTestId('calendar-next'));
    expect(daysCovered('later')).toEqual(datesBetween('2027-01-12', '2027-01-14'));
  });

  it('running since an earlier month: every day shown', () => {
    renderCalendar([makeProject('long', { plannedStart: '2026-11-02', plannedEnd: '2027-01-29' })]);
    expect(daysCovered('long')).toEqual(datesBetween('2026-11-30', '2027-01-03'));
  });

  it('a month of six week rows: on its last day', () => {
    vi.setSystemTime(new Date(2026, 7, 8, 12));
    renderCalendar([makeProject('last', { plannedStart: '2026-08-31', plannedEnd: '2026-08-31' })]);
    expect(daysCovered('last')).toEqual(['2026-08-31']);
  });

  it('two projects on the same days: neither covers the other', () => {
    renderCalendar([span, { ...span, id: 'other' }]);
    const [a, b] = ['span', 'other'].map(
      (id) => screen.getAllByTestId(`calendar-bar-${id}`)[0]!.style.top,
    );
    expect(a).not.toBe(b);
  });
});

describe('AC-456: a project with a start and no end is a one-day block', () => {
  it('covers its start date only', () => {
    renderCalendar([makeProject('block', { plannedStart: '2026-12-15' })]);
    expect(daysCovered('block')).toEqual(['2026-12-15']);
  });
});

describe('AC-846: each day sits under its weekday', () => {
  it.each(['month', 'week'])('%s view', (view) => {
    renderCalendar([]);
    fireEvent.click(screen.getByTestId(`calendar-toggle-${view}`));

    const labels = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'].map((label) =>
      screen.getByText(label),
    );
    const header = labels[0]!.parentElement!;
    const weekday = new Intl.DateTimeFormat('de-DE', { weekday: 'short' });
    const rows = new Set(
      screen.getAllByTestId(new RegExp(`^${DAY}`)).map((cell) => cell.parentElement!),
    );
    expect(rows.size).toBe(view === 'month' ? 5 : 1);
    for (const row of rows) {
      expect(daysOf(row).map((iso) => weekday.format(parseISO(iso)))).toEqual(
        [...header.children].map((cell) => cell.textContent),
      );
      // The number a user reads is the day the cell stands for.
      expect(
        [...row.querySelectorAll(`[data-testid^="${DAY}"]`)].map((c) => c.textContent),
      ).toEqual(daysOf(row).map((iso) => String(Number(iso.slice(-2)))));
    }
  });
});

describe('AC-924: the calendar shows the count of projects before Abnahme without dates', () => {
  const BEFORE_ABNAHME: WorkflowState[] = [
    'anfrage',
    'angebot',
    'beauftragt',
    'geplant',
    'in_arbeit',
  ];
  const FROM_ABNAHME: WorkflowState[] = ['abnahme', 'rechnung_faellig', 'abgerechnet', 'erledigt'];

  it.each(BEFORE_ABNAHME)('counts one in %s', (status) => {
    renderCalendar([makeProject('subject', { status })]);
    expect(screen.getByTestId('no-dates-counter')).toHaveTextContent('1 Projekte ohne Termin');
  });

  it.each(FROM_ABNAHME)('does not count one in %s', (status) => {
    // The second project keeps the counter on screen.
    renderCalendar([makeProject('subject', { status }), makeProject('counted', {})]);
    expect(screen.getByTestId('no-dates-counter')).toHaveTextContent('1 Projekte ohne Termin');
  });

  it('counts the undated projects that are not archived', () => {
    renderCalendar([
      makeProject('u-1', {}),
      makeProject('u-2', {}),
      makeProject('archived', { deleted: true }),
      makeProject('start-only', { plannedStart: '2026-12-15' }),
      makeProject('dated', { plannedStart: '2026-12-15', plannedEnd: '2026-12-16' }),
    ]);
    expect(screen.getByTestId('no-dates-counter')).toHaveTextContent('2 Projekte ohne Termin');
  });
});
