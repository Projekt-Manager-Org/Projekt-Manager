/**
 * The planned dates of a project, edited as one range: opened from the Project
 * Detail Page and from the side panel, what the save sends, and what a failed
 * save or a live refresh leaves in the dialog. That the server stores or
 * refuses the range is projects-dates.test.ts.
 *
 * The API client is stubbed at the module boundary; real stores run.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router';
import type { ApiResult } from '@/api/client';
import { STRINGS } from '@/config/strings';
import type { Project } from '@/domain/types';
import { deferred, expectDialogLocked } from '@/test/dialogInFlight';

const updateDates = vi.fn<(id: string, dates: unknown) => Promise<ApiResult<Project>>>();

const PROJECT: Project = {
  id: 'p-42',
  number: 'P-042',
  title: 'Dachsanierung',
  status: 'geplant',
  statusChangedAt: '2026-12-01T00:00:00Z',
  plannedStart: '2027-01-03',
  plannedEnd: '2027-01-05',
  customerId: 'c-1',
  customer: null,
  siteAddress: null,
  assignedWorkers: [],
  estimatedValue: null,
  notes: null,
  deleted: false,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
  createdBy: null,
  updatedBy: null,
};

/** What the server holds: a confirmed save changes it. */
let stored = PROJECT;

vi.mock('@/api/client', async (importOriginal) => {
  const empty = vi.fn().mockResolvedValue({ ok: true, data: { data: [], total: 0 } });
  return {
    ...(await importOriginal<typeof import('@/api/client')>()),
    projectApi: {
      list: async () => ({ ok: true, data: { data: [stored], total: 1 } }),
      get: vi.fn(async () => ({ ok: true, data: stored })),
      updateDates: async (id: string, dates: unknown) => {
        const result = await updateDates(id, dates);
        if (result.ok) stored = result.data;
        return result;
      },
    },
    userApi: { list: vi.fn().mockResolvedValue({ ok: true, data: { users: [], total: 0 } }) },
    messageApi: { list: vi.fn().mockResolvedValue({ ok: true, data: { data: [] } }) },
    attachmentApi: { list: empty, listTrash: empty },
    auditApi: { list: empty },
    invoicesApi: { listByProject: empty },
  };
});

const { ProjectDetailPage } = await import('@/ui/detail/ProjectDetailPage');
const { ProjectDetailPanel } = await import('@/ui/detail/ProjectDetailPanel');
const { useAuthStore } = await import('@/state/authStore');
const { useProjectStore } = await import('@/state/projectStore');

const start = () => screen.getByTestId('project-dates-start-input');
const end = () => screen.getByTestId('project-dates-end-input');
const type = (input: HTMLElement, value: string) => {
  input.focus();
  fireEvent.change(input, { target: { value } });
};
const save = () => userEvent.click(screen.getByTestId('project-dates-save'));

async function openFromPage() {
  render(
    <MemoryRouter initialEntries={[`/projects/${PROJECT.id}`]}>
      <Routes>
        <Route path="/projects/:id" element={<ProjectDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
  await userEvent.click(await screen.findByTestId('project-detail-dates-edit'));
}

async function openFromPanel() {
  render(
    <MemoryRouter>
      <ProjectDetailPanel project={PROJECT} onClose={vi.fn()} />
    </MemoryRouter>,
  );
  await userEvent.click(screen.getByTestId('detail-dates-edit'));
}

beforeEach(() => {
  stored = PROJECT;
  updateDates.mockReset().mockResolvedValue({ ok: true, data: PROJECT });
  useAuthStore.setState({
    authUser: {
      id: 'u-1',
      username: 'office',
      displayName: 'Office',
      roles: ['office'],
      email: null,
      themePreference: 'system',
      pushMuted: false,
    },
  });
  useProjectStore.setState({ projects: [PROJECT], mutationError: null });
});

describe('AC-873: both dates changed, in either order, are sent as one range and shown', () => {
  it.each([
    {
      surface: 'page',
      move: 'later, start first',
      open: openFromPage,
      button: 'project-detail-dates-edit',
      enter: () => {
        type(start(), '2027-01-10');
        type(end(), '2027-01-12');
      },
      sent: { plannedStart: '2027-01-10', plannedEnd: '2027-01-12' },
      shown: '10.01. – 12.01.2027',
    },
    {
      surface: 'page',
      move: 'earlier, end first',
      open: openFromPage,
      button: 'project-detail-dates-edit',
      enter: () => {
        type(end(), '2026-12-15');
        type(start(), '2026-12-14');
      },
      sent: { plannedStart: '2026-12-14', plannedEnd: '2026-12-15' },
      shown: '14.12. – 15.12.2026',
    },
    {
      surface: 'side panel',
      move: 'later, start first',
      open: openFromPanel,
      button: 'detail-dates-edit',
      enter: () => {
        type(start(), '2027-01-10');
        type(end(), '2027-01-12');
      },
      sent: { plannedStart: '2027-01-10', plannedEnd: '2027-01-12' },
      shown: '10.01. – 12.01.2027',
    },
  ])('$surface, $move', async ({ open, button, enter, sent, shown }) => {
    updateDates.mockResolvedValue({ ok: true, data: { ...PROJECT, ...sent } });
    await open();
    enter();
    await save();

    await waitFor(() =>
      expect(screen.queryByTestId('project-dates-modal')).not.toBeInTheDocument(),
    );
    expect(updateDates.mock.calls).toEqual([[PROJECT.id, sent]]);
    expect(screen.getByTestId(button)).toHaveTextContent(shown);
  });
});

// The panel opens the same dialog; what one changed date sends is one case.
describe('AC-7, AC-480: a save with one changed date sends the other as stored', () => {
  it.each([
    { edit: 'a new start', input: start, value: '2027-01-04', sent: ['2027-01-04', '2027-01-05'] },
    { edit: 'a new end', input: end, value: '2027-01-08', sent: ['2027-01-03', '2027-01-08'] },
    { edit: 'a cleared end', input: end, value: '', sent: ['2027-01-03', null] },
    // An end without a start is invalid (AC-482), so it goes too.
    { edit: 'a cleared start', input: start, value: '', sent: [null, null] },
  ])('$edit', async ({ input, value, sent }) => {
    await openFromPanel();
    type(input(), value);
    await save();

    const [plannedStart, plannedEnd] = sent;
    expect(updateDates.mock.calls).toEqual([[PROJECT.id, { plannedStart, plannedEnd }]]);
  });
});

it('AC-482: a changed end is sent without its start, not dropped with it', async () => {
  await openFromPanel();
  type(start(), '');
  type(end(), '2027-01-12');
  await save();

  // The server refuses it; dropping the typed end would be a valid save.
  expect(updateDates.mock.calls).toEqual([
    [PROJECT.id, { plannedStart: null, plannedEnd: '2027-01-12' }],
  ]);
});

it('#1507: a refused range stays as typed, with the reason in the dialog only', async () => {
  updateDates.mockResolvedValue({
    ok: false,
    error: { code: 'VALIDATION_ERROR', message: STRINGS.projects.endBeforeStart },
    category: 'validation',
    sessionExpired: false,
  });
  await openFromPanel();
  type(start(), '2027-01-10');
  await save();

  expect(await screen.findByTestId('project-dates-error')).toHaveTextContent(
    STRINGS.projects.endBeforeStart,
  );
  expect([start(), end()].map((input) => (input as HTMLInputElement).value)).toEqual([
    '2027-01-10',
    '2027-01-05',
  ]);
  expect(useProjectStore.getState().mutationError).toBeNull();
});

it('#1507: a live refresh leaves the typed dates alone', async () => {
  await openFromPanel();
  type(start(), '2027-01-10');
  type(end(), '2027-01-12');

  act(() =>
    useProjectStore.setState({
      projects: [{ ...PROJECT, plannedStart: '2027-02-01', plannedEnd: '2027-02-02' }],
    }),
  );

  expect(start()).toHaveValue('2027-01-10');
  expect(end()).toHaveValue('2027-01-12');
});

// The server would record an audit entry for it (AC-623).
it('#1507: a save without a change closes the dialog and sends nothing', async () => {
  await openFromPanel();
  await save();

  await waitFor(() => expect(screen.queryByTestId('project-dates-modal')).not.toBeInTheDocument());
  expect(updateDates).not.toHaveBeenCalled();
});

it('AC-757: locks the dialog while the save is in flight', async () => {
  const update = deferred<ApiResult<Project>>();
  updateDates.mockReturnValue(update.promise);
  await openFromPanel();
  type(end(), '2027-01-08');
  await save();

  await expectDialogLocked(screen.getByTestId('project-dates-modal'));

  await act(async () => update.resolve({ ok: true, data: PROJECT }));
});
