/**
 * KanbanBoard — which projects the board shows, where, in which order,
 * and how a column signals its aged ones (docs/spec/verification.md §15.1).
 *
 * The states and thresholds come from the spec (index.md §3), not from the
 * state config, so a wrong config value fails here.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import type { Project } from '@/domain/types';
import type { WorkflowState } from '@/config/stateConfig';
import { useProjectStore } from '@/state/projectStore';
import { useUIStore } from '@/state/uiStore';
import { installMatchMedia, type MatchMediaStub } from '@/test/matchMediaStub';
import { KanbanBoard } from '@/ui/kanban/KanbanBoard';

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

/** index.md §3 — the buffer states and their aging thresholds in days. */
const BUFFERS: readonly { key: WorkflowState; threshold: number }[] = [
  { key: 'angebot', threshold: 14 },
  { key: 'geplant', threshold: 21 },
  { key: 'abnahme', threshold: 7 },
  { key: 'abgerechnet', threshold: 30 },
];

// Early in the day, and entered late in the day: the thresholds count
// calendar days, not 24-hour periods.
const NOW = new Date(2026, 4, 31, 6);
const daysAgo = (days: number) => new Date(2026, 4, 31 - days, 20).toISOString();

function makeProject(id: string, overrides: Partial<Project>): Project {
  return {
    id,
    version: 1,
    number: id,
    title: `Projekt ${id}`,
    status: 'anfrage',
    statusChangedAt: daysAgo(0),
    plannedStart: null,
    plannedEnd: null,
    customerId: 'c-1',
    customer: null,
    siteAddress: null,
    assignedWorkers: [],
    estimatedValue: null,
    notes: null,
    deleted: false,
    createdAt: daysAgo(100),
    updatedAt: daysAgo(0),
    createdBy: null,
    updatedBy: null,
    ...overrides,
  } as Project;
}

let media: MatchMediaStub | undefined;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  useUIStore.setState(useUIStore.getInitialState(), true);
  useProjectStore.setState(useProjectStore.getInitialState(), true);
});

afterEach(() => {
  vi.useRealTimers();
  media?.restore();
  media = undefined;
});

/**
 * Renders the board and then loads the projects, as the app does; `narrow`
 * leaves no room for an expanded column.
 */
function renderBoard(projects: Project[], { narrow = false } = {}): void {
  media = installMatchMedia(narrow);
  render(
    <MemoryRouter>
      <KanbanBoard />
    </MemoryRouter>,
  );
  act(() => useProjectStore.setState({ projects, loading: false }));
}

const column = (key: WorkflowState) => screen.getByTestId(`kanban-column-${key}`);
const cardIds = (scope: HTMLElement) =>
  within(scope)
    .queryAllByTestId(/^project-card-/)
    .map((card) => card.dataset.testid!.slice('project-card-'.length));

describe('AC-841: every project that is not archived is in the column of its state', () => {
  it('shows each project under the label of its state, and no archived one', () => {
    renderBoard([
      ...STATES.map(({ key }) => makeProject(`p-${key}`, { status: key })),
      makeProject('archived', { status: 'geplant', deleted: true }),
    ]);

    for (const { key, label } of STATES) {
      expect(column(key)).toHaveTextContent(label);
      expect(cardIds(column(key)), label).toEqual([`p-${key}`]);
    }
    expect(cardIds(document.body)).toHaveLength(STATES.length);
  });
});

describe('AC-454: a column orders its cards by entry date', () => {
  it('puts the oldest first', () => {
    // 11.05., 26.05. and 28.04.: the oldest is the last by its displayed text.
    renderBoard([
      makeProject('middle', { statusChangedAt: daysAgo(20) }),
      makeProject('newest', { statusChangedAt: daysAgo(5) }),
      makeProject('oldest', { statusChangedAt: daysAgo(33) }),
    ]);

    expect(cardIds(column('anfrage'))).toEqual(['oldest', 'middle', 'newest']);
  });
});

describe('AC-840: a click on a collapsed column shows its cards', () => {
  it('expands the column', () => {
    renderBoard([makeProject('p-1', { status: 'geplant' })], { narrow: true });
    expect(screen.queryByTestId('project-card-p-1')).toBeNull();

    fireEvent.click(column('geplant'));

    expect(cardIds(column('geplant'))).toEqual(['p-1']);
  });
});

describe.each([
  { shown: 'expanded', narrow: false },
  { shown: 'collapsed', narrow: true },
])('AC-844: an $shown buffer column shows that it holds aged projects', ({ narrow }) => {
  it.each(BUFFERS)('$key from $threshold days on', ({ key, threshold }) => {
    renderBoard([makeProject('aged', { status: key, statusChangedAt: daysAgo(threshold) })], {
      narrow,
    });
    expect(screen.getByTestId(`column-aged-${key}`)).toBeInTheDocument();
  });

  it.each(BUFFERS)('$key not before', ({ key, threshold }) => {
    renderBoard([makeProject('fresh', { status: key, statusChangedAt: daysAgo(threshold - 1) })], {
      narrow,
    });
    expect(column(key)).toBeInTheDocument();
    expect(screen.queryByTestId(`column-aged-${key}`)).toBeNull();
  });
});

describe('AC-466: "Filter aufheben" removes the no-dates filter', () => {
  it('shows the projects with dates again', () => {
    useUIStore.setState({ filterNoDates: true });
    renderBoard([
      makeProject('undated', {}),
      makeProject('start-only', { plannedStart: '2026-06-01' }),
      makeProject('dated', { plannedStart: '2026-06-01', plannedEnd: '2026-06-05' }),
    ]);
    expect(cardIds(document.body)).toEqual(['undated']);

    fireEvent.click(screen.getByRole('button', { name: 'Filter aufheben' }));

    expect(cardIds(document.body).sort()).toEqual(['dated', 'start-only', 'undated']);
  });
});
