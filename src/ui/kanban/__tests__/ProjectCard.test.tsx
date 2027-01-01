/**
 * ProjectCard — a card offers the transitions of its state (AC-842), its
 * buttons ask for confirmation naming the current and the target state
 * (AC-457) and only a confirmed dialog transitions the project, and it
 * shows that its project is late (AC-953) and its dates (AC-845).
 *
 * States, their order and when a project in them is late come from the spec
 * (index.md §3), not from the state config, so a mislabelled, reordered or
 * misconfigured state fails here.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { subDays } from 'date-fns';
import type { Project } from '@/domain/types';
import type { WorkflowState } from '@/config/stateConfig';
import { formatDateOnly } from '@/domain/dateFormat';
import { ProjectCard } from '@/ui/kanban/ProjectCard';
import { ConfirmDialog } from '@/ui/common/ConfirmDialog';
import { useAuthStore } from '@/state/authStore';
import { useConfirmStore } from '@/state/confirmStore';
import { useProjectStore } from '@/state/projectStore';
import { useTimezone } from '@/test/timezone';

/** index.md §3 — the workflow states in order. */
const STATES: readonly { key: WorkflowState; label: string }[] = [
  { key: 'anfrage', label: 'Anfrage' },
  { key: 'angebot', label: 'Angebot' },
  { key: 'beauftragt', label: 'Beauftragt' },
  { key: 'geplant', label: 'Geplant' },
  { key: 'in_arbeit', label: 'In Arbeit' },
  { key: 'abnahme', label: 'Abnahme' },
  { key: 'rechnung_faellig', label: 'Rechnung fällig' },
  { key: 'abgerechnet', label: 'Abgerechnet' },
  { key: 'erledigt', label: 'Erledigt' },
];

const STEPS = STATES.slice(1).map((target, i) => ({ from: STATES[i]!, to: target }));
/** No transition leaves Erledigt (index.md §3). */
const BACKWARD_STEPS = STEPS.filter(({ to }) => to.key !== 'erledigt');

function makeProject(status: WorkflowState, statusChangedAt = '2026-04-01T00:00:00Z'): Project {
  return {
    id: 'p-1',
    version: 1,
    number: 'P-1',
    title: 'Fassade',
    status,
    statusChangedAt,
    plannedStart: null,
    plannedEnd: null,
    createdAt: '2026-04-01T00:00:00Z',
    updatedAt: '2026-04-01T00:00:00Z',
    customerId: 'c-1',
    customer: null,
    siteAddress: null,
    assignedWorkers: [],
    estimatedValue: null,
    notes: null,
    deleted: false,
    createdBy: null,
    updatedBy: null,
  } as Project;
}

const transitionForward = vi.fn();
const transitionBackward = vi.fn();

beforeEach(() => {
  transitionForward.mockReset();
  transitionBackward.mockReset();
  useAuthStore.setState({
    authUser: {
      id: 'u-1',
      username: 'owner',
      displayName: 'Owner',
      roles: ['owner'],
      email: null,
      themePreference: 'system',
      pushMuted: false,
    },
    authError: null,
    sessionChecked: true,
  });
  useConfirmStore.setState({ isOpen: false, resolver: null, message: '' });
  useProjectStore.setState({ mutationInFlight: {}, transitionForward, transitionBackward });
});

function renderCard(
  status: WorkflowState,
  statusChangedAt?: string,
  dates?: Pick<Project, 'plannedStart' | 'plannedEnd'>,
): void {
  render(
    <MemoryRouter>
      <ProjectCard project={{ ...makeProject(status, statusChangedAt), ...dates }} />
      <ConfirmDialog />
    </MemoryRouter>,
  );
}

/** The open dialog's text names `current` first, then `target`. */
function expectDialogNaming(current: string, target: string): void {
  const text = screen.getByRole('dialog').textContent ?? '';
  expect(text).toContain(current);
  expect(text).toContain(target);
  expect(text.indexOf(current)).toBeLessThan(text.indexOf(target));
}

describe('ProjectCard — AC-457: a transition asks for confirmation naming both states', () => {
  it.each(STEPS)('forward: $from.label → $to.label', async ({ from, to }) => {
    renderCard(from.key);
    const button = screen.getByTestId('forward-button-p-1');

    await userEvent.click(button);
    expectDialogNaming(from.label, to.label);
    await userEvent.click(screen.getByTestId('confirm-cancel'));
    expect(screen.queryByTestId('confirm-dialog')).toBeNull();
    expect(transitionForward).not.toHaveBeenCalled();

    await userEvent.click(button);
    expectDialogNaming(from.label, to.label);
    expect(transitionForward).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTestId('confirm-ok'));
    expect(transitionForward).toHaveBeenCalledExactlyOnceWith('p-1');
    expect(transitionBackward).not.toHaveBeenCalled();
  });

  it.each(BACKWARD_STEPS)('backward: $to.label → $from.label', async ({ from, to }) => {
    renderCard(to.key);
    const button = screen.getByTestId('backward-button-p-1');

    await userEvent.click(button);
    expectDialogNaming(to.label, from.label);
    await userEvent.click(screen.getByTestId('confirm-cancel'));
    expect(screen.queryByTestId('confirm-dialog')).toBeNull();
    expect(transitionBackward).not.toHaveBeenCalled();

    await userEvent.click(button);
    expectDialogNaming(to.label, from.label);
    expect(transitionBackward).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTestId('confirm-ok'));
    expect(transitionBackward).toHaveBeenCalledExactlyOnceWith('p-1');
    expect(transitionForward).not.toHaveBeenCalled();
  });
});

describe('ProjectCard — AC-842: a card offers every transition its state allows', () => {
  it.each(STATES)('$label', ({ key }) => {
    renderCard(key);
    const forward = STEPS.some(({ from }) => from.key === key);
    const backward = BACKWARD_STEPS.some(({ to }) => to.key === key);

    expect(screen.queryAllByTestId('forward-button-p-1')).toHaveLength(forward ? 1 : 0);
    expect(screen.queryAllByTestId('backward-button-p-1')).toHaveLength(backward ? 1 : 0);
  });
});

describe('ProjectCard — AC-845: a card shows its dates in the configured format', () => {
  // Planned dates have no zone. East of Berlin, a conversion through one
  // shifts them, which a Berlin or UTC runner cannot see.
  useTimezone('Asia/Tokyo');

  // A range within one year drops the year of its start (ui/workflow-views.md §8.2.2).
  it.each([
    { start: '2026-12-29', end: '2027-01-04', shown: '29.12.2026 – 04.01.2027' },
    { start: '2026-04-14', end: '2026-05-02', shown: '14.04. – 02.05.2026' },
    { start: '2026-04-14', end: null, shown: '14.04.2026' },
    { start: null, end: null, shown: 'Kein Termin' },
  ])('planned $start to $end: $shown', ({ start, end, shown }) => {
    renderCard('geplant', undefined, { plannedStart: start, plannedEnd: end });
    expect(screen.getByTestId('card-dates-p-1').textContent).toBe(shown);
  });

  it('the entry date, not the creation date', () => {
    renderCard('geplant', '2026-04-07T10:00:00Z');
    expect(screen.getByTestId('entry-date-p-1').textContent).toBe('07.04.2026');
  });
});

describe('ProjectCard — AC-953: a card shows that its project is late and why', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** The reason on the card at 06:00 of `today`; null when the card shows none. */
  function lateReason(today: string, status: WorkflowState, project: Partial<Project>) {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${today}T06:00`) });
    renderCard(status, project.statusChangedAt, {
      plannedStart: project.plannedStart ?? null,
      plannedEnd: project.plannedEnd ?? null,
    });
    return screen.queryByTestId('late-reason-p-1')?.textContent ?? null;
  }

  // Evenings; the Monday after both days is Whit Monday.
  const FRIDAY = '2026-05-22T20:00';
  const SATURDAY = '2026-05-23T20:00';

  it.each([
    { key: 'anfrage', entered: FRIDAY, from: '2026-05-27', reason: 'seit 5 Tagen' },
    { key: 'anfrage', entered: SATURDAY, from: '2026-05-28', reason: 'seit 5 Tagen' },
    { key: 'beauftragt', entered: FRIDAY, from: '2026-05-29', reason: 'seit 7 Tagen' },
    { key: 'rechnung_faellig', entered: FRIDAY, from: '2026-05-27', reason: 'seit 5 Tagen' },
    { key: 'angebot', entered: FRIDAY, from: '2026-06-05', reason: 'seit 14 Tagen' },
    { key: 'abnahme', entered: FRIDAY, from: '2026-05-29', reason: 'seit 7 Tagen' },
    { key: 'abgerechnet', entered: FRIDAY, from: '2026-06-05', reason: 'seit 14 Tagen' },
  ] as const)('$key, entered $entered: from $from on', ({ key, entered, from, reason }) => {
    const statusChangedAt = new Date(entered).toISOString();
    const dayBefore = formatDateOnly(subDays(new Date(`${from}T12:00`), 1));
    expect(lateReason(dayBefore, key, { statusChangedAt })).toBeNull();
    cleanup();
    expect(lateReason(from, key, { statusChangedAt })).toBe(reason);
  });

  it.each([
    { planned: 'start today', plannedStart: '2026-06-10', reason: null },
    { planned: 'start yesterday', plannedStart: '2026-06-09', reason: 'Beginn war 09.06.' },
    { planned: 'no start', plannedStart: null, reason: 'Termin fehlt' },
  ])('Geplant, $planned: $reason', ({ plannedStart, reason }) => {
    expect(lateReason('2026-06-10', 'geplant', { plannedStart })).toBe(reason);
  });

  it.each([
    { planned: 'end today', plannedEnd: '2026-06-10', reason: null },
    { planned: 'end yesterday', plannedEnd: '2026-06-09', reason: 'Ende war 09.06.' },
    { planned: 'start last week, no end', plannedEnd: null, reason: null },
  ])('In Arbeit, $planned: $reason', ({ plannedEnd, reason }) => {
    expect(lateReason('2026-06-10', 'in_arbeit', { plannedStart: '2026-06-03', plannedEnd })).toBe(
      reason,
    );
  });

  it('Erledigt: never', () => {
    const past = { plannedStart: '2026-04-01', plannedEnd: '2026-04-02' };
    expect(lateReason('2026-06-10', 'erledigt', past)).toBeNull();
  });
});
