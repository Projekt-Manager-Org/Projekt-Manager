/**
 * KanbanBoard — which projects the board shows, where, in which order, how
 * it counts the late and the unread ones, and its filters
 * (docs/spec/verification.md §15.1, §15.24).
 *
 * The states come from the spec (index.md §3), not from the state config, so
 * a wrong config value fails here.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import type { Project } from '@/domain/types';
import type { WorkflowState } from '@/config/stateConfig';
import { useProjectStore } from '@/state/projectStore';
import { useUIStore } from '@/state/uiStore';
import { useUnreadStore } from '@/state/unreadStore';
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
  useUnreadStore.setState(useUnreadStore.getInitialState(), true);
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

/** Late in every state except Erledigt (index.md §3). */
const LATE = {
  statusChangedAt: daysAgo(40),
  plannedStart: '2026-04-20',
  plannedEnd: '2026-04-24',
};
/** Late in no state. */
const ON_TIME = {
  statusChangedAt: daysAgo(0),
  plannedStart: '2026-06-08',
  plannedEnd: '2026-06-12',
};

const markUnread = (...ids: string[]) =>
  useUnreadStore.setState({ projectIds: new Set(ids), loaded: true });

describe.each([
  { shown: 'expanded', narrow: false, late: /^2 überfällig$/, unread: /^2 neu$/ },
  { shown: 'collapsed', narrow: true, late: /^2$/, unread: /^2$/ },
])('an $shown column', ({ narrow, late, unread }) => {
  it.each(STATES.filter(({ key }) => key !== 'erledigt'))(
    'AC-954: shows how many of its projects are late: $label',
    ({ key }) => {
      renderBoard(
        [
          makeProject('late-1', { status: key, ...LATE }),
          makeProject('late-2', { status: key, ...LATE }),
          makeProject('on-time', { status: key, ...ON_TIME }),
        ],
        { narrow },
      );
      expect(within(column(key)).getByTestId(`column-late-${key}`)).toHaveTextContent(late);
    },
  );

  it('AC-954: shows no count where no project is late', () => {
    renderBoard(
      [
        ...STATES.map(({ key }) => makeProject(`p-${key}`, { status: key, ...ON_TIME })),
        makeProject('done', { status: 'erledigt', ...LATE }),
      ],
      { narrow },
    );
    expect(screen.getAllByTestId(/^column-count-/)).toHaveLength(STATES.length);
    expect(screen.queryAllByTestId(/^column-late-/)).toEqual([]);
  });

  it('AC-961: shows how many of its projects are unread, and no other column does', () => {
    markUnread('unread-1', 'unread-2');
    renderBoard(
      [
        makeProject('unread-1', { status: 'geplant', ...ON_TIME }),
        makeProject('unread-2', { status: 'geplant', ...ON_TIME }),
        makeProject('read-1', { status: 'geplant', ...ON_TIME }),
        makeProject('read-2', { status: 'abnahme', ...ON_TIME }),
      ],
      { narrow },
    );
    expect(screen.getAllByTestId(/^column-unread-/)).toEqual([
      within(column('geplant')).getByTestId('column-unread-geplant'),
    ]);
    expect(screen.getByTestId('column-unread-geplant')).toHaveTextContent(unread);
  });
});

/** A counter above the board; a column header's name has more than the count in it. */
const counter = (name: string) => screen.getByRole('button', { name });
const shownCards = () => cardIds(document.body).sort();

describe('the counters above the board', () => {
  const PROJECTS = [
    makeProject('late', { status: 'anfrage', ...LATE }),
    makeProject('late-unread', { status: 'abnahme', ...LATE }),
    makeProject('unread-1', { status: 'geplant', ...ON_TIME }),
    makeProject('unread-2', { status: 'erledigt', ...ON_TIME }),
    makeProject('neither', { status: 'geplant', ...ON_TIME }),
    makeProject('archived', { status: 'anfrage', ...LATE, deleted: true }),
  ];
  const ON_BOARD = ['late', 'late-unread', 'neither', 'unread-1', 'unread-2'];

  beforeEach(() => markUnread('late-unread', 'unread-1', 'unread-2', 'archived'));

  it('AC-955: count the late and the unread projects that are on the board', () => {
    renderBoard(PROJECTS);
    expect(counter('2 überfällig')).toBeEnabled();
    expect(counter('3 neu')).toBeEnabled();
  });

  it('AC-955: a board without late projects shows a zero', () => {
    renderBoard([makeProject('on-time', ON_TIME)]);
    expect(counter('0 überfällig')).toBeVisible();
  });

  it.each([
    { name: '2 überfällig', counted: ['late', 'late-unread'] },
    { name: '3 neu', counted: ['late-unread', 'unread-1', 'unread-2'] },
  ])('AC-956: a click on $name shows only what it counts', ({ name, counted }) => {
    renderBoard(PROJECTS);
    // A column the user collapsed opens too.
    fireEvent.click(screen.getByTestId('column-header-abnahme'));
    expect(shownCards()).not.toContain('late-unread');

    fireEvent.click(counter(name));

    expect(shownCards()).toEqual(counted);
  });

  it('AC-956: on a board too narrow for its columns too, and one counter after the other', () => {
    renderBoard(PROJECTS, { narrow: true });
    expect(shownCards()).toEqual([]);

    fireEvent.click(counter('2 überfällig'));
    expect(shownCards()).toEqual(['late', 'late-unread']);

    fireEvent.click(counter('3 neu'));
    expect(shownCards()).toEqual(['late-unread', 'unread-1', 'unread-2']);
  });

  it.each(['2 überfällig', '3 neu'])('AC-959: a second click on %s shows all again', (name) => {
    renderBoard(PROJECTS);
    fireEvent.click(counter(name));
    expect(shownCards()).not.toEqual(ON_BOARD);

    fireEvent.click(counter(name));

    expect(shownCards()).toEqual(ON_BOARD);
  });

  it('AC-958: the filter is gone once no project matches it, also for later ones', () => {
    renderBoard(PROJECTS);
    fireEvent.click(counter('2 überfällig'));
    const load = (projects: Project[]) => act(() => useProjectStore.setState({ projects }));

    load([makeProject('moved-on', ON_TIME), makeProject('other', ON_TIME)]);
    expect(shownCards()).toEqual(['moved-on', 'other']);

    load([makeProject('moved-on', LATE), makeProject('other', ON_TIME)]);
    expect(shownCards()).toEqual(['moved-on', 'other']);
  });
});

describe('AC-959: "Filter aufheben" shows all projects again', () => {
  it.each(['noDates', 'late', 'unread'] as const)('from the %s filter', (boardFilter) => {
    markUnread('unread');
    useUIStore.setState({ boardFilter });
    renderBoard([
      makeProject('noDates', { status: 'anfrage' }),
      makeProject('late', { status: 'anfrage', ...LATE }),
      makeProject('unread', { status: 'anfrage', ...ON_TIME }),
      makeProject('start-only', { status: 'anfrage', plannedStart: '2026-06-01' }),
    ]);
    expect(shownCards()).toEqual([boardFilter]);

    fireEvent.click(screen.getByRole('button', { name: 'Filter aufheben' }));

    expect(shownCards()).toEqual(['late', 'noDates', 'start-only', 'unread']);
  });
});
