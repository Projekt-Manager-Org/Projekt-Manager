/**
 * ProjectCard — a card offers the transitions of its state (AC-842), its
 * buttons ask for confirmation naming the current and the target state
 * (AC-457) and only a confirmed dialog transitions the project, and it
 * shows that its project is aged (AC-843) and its dates (AC-845).
 *
 * States, their order and their aging thresholds come from the spec
 * (index.md §3), not from the state config, so a mislabelled, reordered or
 * misconfigured state fails here.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import type { Project } from '@/domain/types';
import type { WorkflowState } from '@/config/stateConfig';
import { ProjectCard } from '@/ui/kanban/ProjectCard';
import { ConfirmDialog } from '@/ui/common/ConfirmDialog';
import { useAuthStore } from '@/state/authStore';
import { useConfirmStore } from '@/state/confirmStore';
import { useProjectStore } from '@/state/projectStore';
import { useTimezone } from '@/test/timezone';

/** index.md §3 — the workflow states in order. */
const STATES: readonly { key: WorkflowState; label: string; agingDays?: number }[] = [
  { key: 'anfrage', label: 'Anfrage', agingDays: 3 },
  { key: 'angebot', label: 'Angebot', agingDays: 14 },
  { key: 'beauftragt', label: 'Beauftragt', agingDays: 5 },
  { key: 'geplant', label: 'Geplant', agingDays: 21 },
  { key: 'in_arbeit', label: 'In Arbeit' },
  { key: 'abnahme', label: 'Abnahme', agingDays: 7 },
  { key: 'rechnung_faellig', label: 'Rechnung fällig', agingDays: 3 },
  { key: 'abgerechnet', label: 'Abgerechnet', agingDays: 30 },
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

describe('ProjectCard — AC-843: a card shows that its project is aged', () => {
  // Early in the day, and entered late in the day: the threshold counts
  // calendar days, not 24-hour periods.
  const NOW = new Date(2026, 4, 31, 6);
  const enteredDaysAgo = (days: number) => new Date(2026, 4, 31 - days, 20).toISOString();

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** The bold entry date. */
  const showsAged = () => screen.getByTestId('entry-date-p-1').className.includes('entryDateBold');

  it('the class that marks it sets a bold weight', () => {
    const css = readFileSync(
      path.resolve(import.meta.dirname, '../ProjectCard.module.css'),
      'utf8',
    );
    const rule = /\.entryDateBold\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(rule).toMatch(/font-weight:\s*(?:bold|[7-9]00)\s*;/);
  });

  const aging = STATES.flatMap(({ agingDays, ...state }) =>
    agingDays === undefined ? [] : [{ ...state, agingDays }],
  );

  it.each(aging)('$label from $agingDays days on', ({ key, agingDays }) => {
    renderCard(key, enteredDaysAgo(agingDays));
    expect(showsAged()).toBe(true);
  });

  it.each(aging)('$label not before', ({ key, agingDays }) => {
    renderCard(key, enteredDaysAgo(agingDays - 1));
    expect(showsAged()).toBe(false);
  });

  it.each(STATES.filter(({ agingDays }) => agingDays === undefined))('$label never', ({ key }) => {
    renderCard(key, enteredDaysAgo(999));
    expect(showsAged()).toBe(false);
  });
});
