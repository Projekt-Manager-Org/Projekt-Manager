/**
 * projectManagementStore keeps a create's IDEMPOTENCY_CONFLICT message
 * through a later list refetch (#1134).
 *
 * The API client is stubbed so no network is needed.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ApiResult } from '@/api/client';
import type { Project } from '@/domain/types';

type ProjectCreateResult = ApiResult<Project>;
type ProjectListResult = ApiResult<{ data: Project[]; total: number }>;

const projectCreateMock = vi.fn<() => Promise<ProjectCreateResult>>();
const projectListMock = vi.fn<() => Promise<ProjectListResult>>();

vi.mock('@/api/client', () => ({
  customerApi: {
    list: vi.fn(),
    create: vi.fn(),
    get: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
  projectApi: {
    list: (...args: unknown[]) => projectListMock(...(args as Parameters<typeof projectListMock>)),
    create: (...args: unknown[]) =>
      projectCreateMock(...(args as Parameters<typeof projectCreateMock>)),
    get: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    updateDates: vi.fn(),
    transitionForward: vi.fn(),
    transitionBackward: vi.fn(),
  },
  authApi: {
    me: vi.fn().mockResolvedValue({ ok: false }),
    login: vi.fn(),
    logout: vi.fn(),
  },
  userApi: { list: vi.fn() },
}));

const { useProjectManagementStore } = await import('@/state/projectManagementStore');

function conflictResult<T>(): ApiResult<T> {
  return {
    ok: false,
    error: {
      code: 'IDEMPOTENCY_CONFLICT',
      message: 'Diese Anfrage-ID wurde bereits mit abweichenden Daten verwendet.',
    },
    category: 'server_error',
    sessionExpired: false,
  };
}

describe('projectManagementStore.createProject on IDEMPOTENCY_CONFLICT', () => {
  beforeEach(() => {
    useProjectManagementStore.setState({
      projects: [],
      customers: [],
      loading: false,
      error: null,
    });
    projectCreateMock.mockReset();
    projectListMock.mockReset();
    projectListMock.mockResolvedValue({
      ok: true,
      data: { data: [], total: 0 },
    });
  });

  it('keeps the message through a later list refetch, e.g. on project_changed (#1134)', async () => {
    projectCreateMock.mockResolvedValueOnce(conflictResult<Project>());
    await useProjectManagementStore.getState().createProject({
      id: 'fake-uuid',
      number: 'P-1',
      title: 't',
      customerId: 'c-1',
    });

    await useProjectManagementStore.getState().fetchProjects();

    expect(useProjectManagementStore.getState().error).toBe(
      'Diese Anfrage-ID wurde bereits mit abweichenden Daten verwendet.',
    );
  });
});
