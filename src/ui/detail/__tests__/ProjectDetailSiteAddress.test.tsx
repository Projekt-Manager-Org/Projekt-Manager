/**
 * Component tests for the `Baustelle` line, rendered on both the Project
 * Detail Panel (workflow-views.md §8.4) and the Project Detail Page
 * (project-detail.md §8.15.2).
 */

import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router';
import { STRINGS } from '@/config/strings';
import type { ApiResult } from '@/api/client';
import type { Address, Customer, Project } from '@/domain/types';

type ProjectGetResult = ApiResult<Project>;

const projectGetMock = vi.fn<() => Promise<ProjectGetResult>>();

vi.mock('@/api/client', async (importActual) => {
  const actual = (await importActual()) as Record<string, unknown>;
  return {
    ...actual,
    projectApi: {
      list: vi.fn().mockResolvedValue({ ok: true, data: { data: [], total: 0 } }),
      get: (...args: unknown[]) => projectGetMock(...(args as Parameters<typeof projectGetMock>)),
      create: vi.fn(),
      update: vi.fn(),
      updateDates: vi.fn(),
      delete: vi.fn(),
      transitionForward: vi.fn(),
      transitionBackward: vi.fn(),
    },
    customerApi: {
      list: vi.fn().mockResolvedValue({ ok: true, data: { customers: [], total: 0 } }),
      get: vi.fn(),
    },
    userApi: {
      list: vi.fn().mockResolvedValue({ ok: true, data: { users: [], total: 0 } }),
    },
    authApi: {
      login: vi.fn(),
      logout: vi.fn(),
      me: vi.fn().mockResolvedValue({ ok: false }),
    },
    messageApi: { list: vi.fn().mockResolvedValue({ ok: true, data: { data: [] } }) },
    attachmentApi: {
      list: vi.fn().mockResolvedValue({ ok: true, data: { data: [] } }),
      initUpload: vi.fn(),
      completeUpload: vi.fn(),
      delete: vi.fn(),
      bulkFetch: vi.fn(),
    },
    auditApi: {
      list: vi.fn().mockResolvedValue({ ok: true, data: { data: [], nextCursor: null } }),
    },
  };
});

const { ProjectDetailPanel } = await import('@/ui/detail/ProjectDetailPanel');
const { ProjectDetailPage } = await import('@/ui/detail/ProjectDetailPage');
const { useAuthStore } = await import('@/state/authStore');
const { useProjectStore } = await import('@/state/projectStore');

const SITE: Address = { street: 'Goethestr. 18', zip: '51103', city: 'Köln' };
const CUSTOMER_ADDRESS: Address = { street: 'Rheinuferstr. 44', zip: '50996', city: 'Köln' };

function customerWith(address: Address | null): Customer {
  return {
    id: 'c-1',
    version: 1,
    name: 'Hausverwaltung Rheinblick',
    phone: null,
    email: null,
    address,
    ustId: null,
    notes: null,
    createdAt: '2026-04-01T00:00:00Z',
    updatedAt: '2026-04-01T00:00:00Z',
    createdBy: null,
    updatedBy: null,
  };
}

function makeProject(siteAddress: Address | null, customerAddress: Address | null): Project {
  const customer = customerWith(customerAddress);
  return {
    id: 'p-42',
    number: 'P-042',
    title: 'Dachsanierung',
    status: 'geplant',
    statusChangedAt: '2026-04-01T00:00:00Z',
    plannedStart: null,
    plannedEnd: null,
    customerId: customer.id,
    customer: {
      id: customer.id,
      version: 1,
      name: customer.name,
      phone: customer.phone,
      email: customer.email,
      address: customer.address,
      ustId: null,
      notes: null,
    },
    siteAddress,
    assignedWorkers: [],
    estimatedValue: null,
    notes: null,
    deleted: false,
    createdAt: '2026-04-01T00:00:00Z',
    updatedAt: '2026-04-01T00:00:00Z',
    createdBy: null,
    updatedBy: null,
  };
}

function setAuthOwner(): void {
  useAuthStore.setState({
    authUser: {
      id: 'u-owner',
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
  setAuthOwner();
  projectGetMock.mockReset();
  // Hard-reset the project store between tests. The panel reads
  // `currentProject = projects.find(p => p.id === project.id) ?? project`,
  // so a stale entry under the same id ('p-42') from a prior test would
  // shadow the freshly-passed prop and render the wrong addresses.
  useProjectStore.setState({ projects: [], mutationInFlight: {}, mutationError: null });
});

function renderPanel(project: Project) {
  return render(
    <MemoryRouter>
      <ProjectDetailPanel project={project} onClose={vi.fn()} />
    </MemoryRouter>,
  );
}

function renderPage(project: Project) {
  projectGetMock.mockResolvedValue({ ok: true, data: project });
  useProjectStore.setState({
    projects: [project],
    mutationInFlight: {},
    mutationError: null,
  });
  return render(
    <MemoryRouter initialEntries={[`/projects/${project.id}`]}>
      <Routes>
        <Route path="/projects/:id" element={<ProjectDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

// The Baustelle line renders on both surfaces; each case runs on both.
const SURFACES = [
  {
    surface: 'panel',
    show: (project: Project) => {
      renderPanel(project);
      return screen.findByTestId('detail-site-address');
    },
  },
  {
    surface: 'page',
    show: (project: Project) => {
      renderPage(project);
      return screen.findByTestId('project-detail-site-address');
    },
  },
];

describe('Baustelle line — a project with its own site address shows it (AC-489)', () => {
  it.each(SURFACES)('$surface', async ({ show }) => {
    const line = await show(makeProject(SITE, CUSTOMER_ADDRESS));

    expect(line).toHaveTextContent(SITE.street);
    expect(line).toHaveTextContent(SITE.zip);
    expect(line).toHaveTextContent(SITE.city);
    expect(line).not.toHaveTextContent(CUSTOMER_ADDRESS.street);
    expect(line).not.toHaveTextContent(CUSTOMER_ADDRESS.zip);
  });
});

describe('Baustelle line — without a site address, the customer address followed by "(Kundenadresse)" (AC-490)', () => {
  it.each(SURFACES)('$surface', async ({ show }) => {
    const line = await show(makeProject(null, CUSTOMER_ADDRESS));

    const text = line.textContent ?? '';
    const hintAt = text.indexOf(STRINGS.projects.siteAddressFallbackHint);
    expect(hintAt).toBeGreaterThan(-1);
    for (const part of [CUSTOMER_ADDRESS.street, CUSTOMER_ADDRESS.zip, CUSTOMER_ADDRESS.city]) {
      const partAt = text.indexOf(part);
      expect(partAt).toBeGreaterThan(-1);
      expect(partAt).toBeLessThan(hintAt);
    }
  });
});

describe('Baustelle line — exactly one map link, to the address shown; none without one (AC-283)', () => {
  const LINKED = SURFACES.flatMap(({ surface, show }) => [
    {
      surface,
      show,
      shown: 'own site address',
      site: SITE,
      customer: CUSTOMER_ADDRESS,
      linked: SITE,
    },
    {
      surface,
      show,
      shown: 'customer address',
      site: null,
      customer: CUSTOMER_ADDRESS,
      linked: CUSTOMER_ADDRESS,
    },
  ]);

  it.each(LINKED)('$surface, $shown', async ({ show, site, customer, linked }) => {
    await show(makeProject(site, customer));

    const links = screen.getAllByRole('link', { name: STRINGS.ui.openMaps });
    expect(links).toHaveLength(1);
    const href = links[0]!.getAttribute('href') ?? '';
    expect(href).toContain(encodeURIComponent(linked.street));
    expect(href).toContain(encodeURIComponent(linked.zip));
    expect(href).toContain(encodeURIComponent(linked.city));
  });

  it.each(SURFACES)('$surface, no address', async ({ show }) => {
    await show(makeProject(null, null));

    expect(screen.queryByRole('link', { name: STRINGS.ui.openMaps })).toBeNull();
  });
});
