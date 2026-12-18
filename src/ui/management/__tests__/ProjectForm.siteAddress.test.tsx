/**
 * Component tests for the Baustelle group, shared by the project Create
 * form and the Baustelle edit dialog of the Project Detail Page.
 *
 * The API client is stubbed at module boundary; real stores run.
 */

import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router';
import { STRINGS } from '@/config/strings';
import type { ApiResult } from '@/api/client';
import type { Customer, Project } from '@/domain/types';

type ProjectListResult = ApiResult<{ data: Project[]; total: number }>;
type CustomerListResult = ApiResult<{ customers: Customer[]; total: number }>;
type ProjectCreateResult = ApiResult<Project>;
type ProjectGetResult = ApiResult<Project>;
type ProjectUpdateResult = ApiResult<Project>;

const projectListMock = vi.fn<() => Promise<ProjectListResult>>();
const customerListMock = vi.fn<() => Promise<CustomerListResult>>();
const projectCreateMock = vi.fn<() => Promise<ProjectCreateResult>>();
const projectGetMock = vi.fn<() => Promise<ProjectGetResult>>();
const projectUpdateMock = vi.fn<() => Promise<ProjectUpdateResult>>();

vi.mock('@/api/client', async (importActual) => {
  const actual = (await importActual()) as Record<string, unknown>;
  return {
    ...actual,
    projectApi: {
      list: (...args: unknown[]) =>
        projectListMock(...(args as Parameters<typeof projectListMock>)),
      get: (...args: unknown[]) => projectGetMock(...(args as Parameters<typeof projectGetMock>)),
      create: (...args: unknown[]) =>
        projectCreateMock(...(args as Parameters<typeof projectCreateMock>)),
      update: (...args: unknown[]) =>
        projectUpdateMock(...(args as Parameters<typeof projectUpdateMock>)),
      updateDates: vi.fn(),
      delete: vi.fn(),
      transitionForward: vi.fn(),
      transitionBackward: vi.fn(),
    },
    customerApi: {
      list: (...args: unknown[]) =>
        customerListMock(...(args as Parameters<typeof customerListMock>)),
      get: vi.fn(),
      create: vi.fn(),
      delete: vi.fn(),
      update: vi.fn(),
    },
    authApi: {
      me: vi.fn().mockResolvedValue({ ok: false }),
      login: vi.fn(),
      logout: vi.fn(),
    },
    userApi: { list: vi.fn().mockResolvedValue({ ok: true, data: { users: [], total: 0 } }) },
    attachmentApi: {
      list: vi.fn().mockResolvedValue({ ok: true, data: { data: [] } }),
      initUpload: vi.fn(),
      completeUpload: vi.fn(),
      delete: vi.fn(),
      downloadUrl: vi.fn(),
      bulkFetch: vi.fn(),
    },
    auditApi: {
      list: vi.fn().mockResolvedValue({ ok: true, data: { data: [], nextCursor: null } }),
    },
  };
});

const { ProjectManagement } = await import('@/ui/management/ProjectManagement');
const { ProjectDetailPage } = await import('@/ui/detail/ProjectDetailPage');
const { useAuthStore } = await import('@/state/authStore');
const { useProjectManagementStore } = await import('@/state/projectManagementStore');
const { useProjectStore } = await import('@/state/projectStore');

const SEED_CUSTOMER: Customer = {
  id: 'c-1',
  version: 1,
  name: 'Hausverwaltung Rheinblick',
  phone: null,
  email: null,
  address: { street: 'Rheinuferstr. 44', zip: '50996', city: 'Köln' },
  ustId: null,
  notes: null,
  createdAt: '2026-04-01T00:00:00Z',
  updatedAt: '2026-04-01T00:00:00Z',
  createdBy: null,
  updatedBy: null,
};

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 'p-1',
    number: 'P-001',
    title: 'Dachsanierung',
    status: 'geplant',
    statusChangedAt: '2026-04-01T00:00:00Z',
    plannedStart: null,
    plannedEnd: null,
    customerId: SEED_CUSTOMER.id,
    customer: {
      id: SEED_CUSTOMER.id,
      version: 1,
      name: SEED_CUSTOMER.name,
      phone: null,
      email: null,
      address: SEED_CUSTOMER.address,
      ustId: null,
      notes: null,
    },
    siteAddress: null,
    assignedWorkers: [],
    estimatedValue: null,
    notes: null,
    deleted: false,
    createdAt: '2026-04-01T00:00:00Z',
    updatedAt: '2026-04-01T00:00:00Z',
    createdBy: null,
    updatedBy: null,
    ...overrides,
  };
}

function ok<T>(data: T): ApiResult<T> {
  return { ok: true, data };
}

beforeAll(() => {
  if (!window.matchMedia) {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }),
    });
  }
});

beforeEach(() => {
  projectListMock.mockReset();
  customerListMock.mockReset();
  projectCreateMock.mockReset();
  projectGetMock.mockReset();
  projectUpdateMock.mockReset();
  projectListMock.mockResolvedValue(ok({ data: [], total: 0 }));
  customerListMock.mockResolvedValue(ok({ customers: [SEED_CUSTOMER], total: 1 }));
  projectCreateMock.mockResolvedValue(ok(makeProject()));
  projectUpdateMock.mockResolvedValue(ok(makeProject()));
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
  useProjectManagementStore.setState({
    projects: [],
    customers: [SEED_CUSTOMER],
    loading: false,
    error: null,
    showArchived: false,
  });
  useProjectStore.setState({
    projects: [],
    mutationInFlight: {},
    mutationError: null,
  });
});

async function openCreateForm() {
  render(
    <MemoryRouter>
      <ProjectManagement />
    </MemoryRouter>,
  );
  await userEvent.click(screen.getByTestId('project-create-button'));
}

/** Opens the Baustelle edit dialog of the Project Detail Page, the edit surface. */
async function openEditDialog(project: Project) {
  projectGetMock.mockResolvedValue(ok(project));
  useProjectStore.setState({
    projects: [project],
    mutationInFlight: {},
    mutationError: null,
  });
  render(
    <MemoryRouter initialEntries={[`/projects/${project.id}`]}>
      <Routes>
        <Route path="/projects/:id" element={<ProjectDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
  await userEvent.click(await screen.findByTestId('project-detail-site-address-edit'));
  await screen.findByTestId('site-address-modal');
}

const STORED_SITE = { street: 'Goethestr. 18', zip: '51103', city: 'Köln' };

function toggle(): HTMLInputElement {
  return screen.getByLabelText(STRINGS.projects.siteAddressIdenticalToggle) as HTMLInputElement;
}

function siteInputs(): HTMLInputElement[] {
  return ['street', 'zip', 'city'].map(
    (field) => screen.getByTestId(`project-site-${field}-input`) as HTMLInputElement,
  );
}

async function setToggle(on: boolean) {
  if (toggle().checked !== on) await userEvent.click(toggle());
}

// Both forms carrying the Baustelle group. The edit dialog opens on a
// project with its own site address, the case a wrong save would wipe.
const SURFACES = [
  { surface: 'create form', open: openCreateForm },
  {
    surface: 'edit dialog',
    open: () => openEditDialog(makeProject({ siteAddress: STORED_SITE })),
  },
];

describe('Baustelle edit dialog — the toggle starts off exactly when the project has its own site (AC-510)', () => {
  it('starts on for a project without its own site address', async () => {
    await openEditDialog(makeProject({ siteAddress: null }));

    expect(toggle().checked).toBe(true);
  });

  it('starts off, with the stored address filled in, for a project with its own site address', async () => {
    await openEditDialog(makeProject({ siteAddress: STORED_SITE }));

    expect(toggle().checked).toBe(false);
    expect(siteInputs().map((input) => input.value)).toEqual([
      STORED_SITE.street,
      STORED_SITE.zip,
      STORED_SITE.city,
    ]);
  });
});

describe('Baustelle toggle on — the address inputs are read-only (AC-816)', () => {
  it.each(SURFACES)('$surface', async ({ open }) => {
    await open();

    await setToggle(false);
    await setToggle(true);

    for (const input of siteInputs()) expect(input).toBeDisabled();
  });
});

describe('Baustelle toggle — switching it stores nothing until save (AC-488)', () => {
  it.each(SURFACES)('$surface', async ({ open }) => {
    await open();

    await setToggle(false);
    const [street] = siteInputs();
    await userEvent.clear(street!);
    await userEvent.type(street!, 'Schillerstr. 4');
    await setToggle(true);
    await setToggle(false);

    expect(projectCreateMock).not.toHaveBeenCalled();
    expect(projectUpdateMock).not.toHaveBeenCalled();
  });
});
