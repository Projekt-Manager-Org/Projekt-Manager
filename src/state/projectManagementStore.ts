/**
 * Project management view state — list with search, create, archive, purge, restore.
 *
 * Separate from the Kanban projectStore so management search/filtering
 * does not interfere with the Kanban board's full project list.
 */

import { create } from 'zustand';
import type { Address, Project, Customer } from '@/domain/types';
import {
  projectApi,
  customerApi,
  workerApi,
  type ApiError,
  type ProjectSortKey,
  type SortDir,
} from '@/api/client';
import { createAnswerOrder } from './answerOrder';
import { useAuthStore } from './authStore';
import { handleSessionExpired } from './sessionExpired';
import { useProjectStore } from './projectStore';
import { useStorageUsageStore } from './storageUsageStore';

export type Worker = { userId: string; displayName: string };

// Re-export the sort-key/direction types so UI components reach them
// through the state layer (the API client is off-limits to UI per
// ESLint `no-restricted-imports`).
export type { ProjectSortKey, SortDir };

const listAnswers = createAnswerOrder();

/** Call once the store shows a confirmed change of this user (see `createAnswerOrder`). */
function reloadAfterOwnChange(): void {
  // Confirmed after the sign-out: a request would only report an expired session.
  if (!useAuthStore.getState().authUser) return;
  listAnswers('projects')();
  void useProjectManagementStore.getState().fetchProjects();
  void useProjectStore.getState().fetchProjects();
}

/** The search and filters of the last request. */
let lastAsked = '';

/**
 * Result of `createProject`. Mirrors `CreateCustomerOutcome` — see that
 * type's comment for the meaning of `'conflict'`. `'number_taken'`: another
 * project already has the number (AC-476).
 */
export type CreateProjectOutcome = {
  status: 'ok' | 'error' | 'conflict' | 'number_taken';
};

/** A project create is refused as a plain conflict only for its number (AC-476). */
export const isNumberTaken = (error: ApiError) => error.code === 'CONFLICT';

interface ProjectManagementState {
  projects: Project[];
  /** Every customer, for the customer field (`CustomerPicker`). */
  customers: Customer[];
  customersLoading: boolean;
  /** Failure of the last customer load; the next one clears it (AC-872). */
  customersError: string | null;
  /**
   * Assignable-worker pool for the Mitarbeiter filter dropdown. Loaded
   * once via `fetchWorkers` (lazy — only when the filter is opened or
   * when a saved selection needs to be hydrated). Shape mirrors
   * `Project.assignedWorkers` so the UI can reuse the same chip type.
   */
  workers: Worker[];
  /** No list for the current search and filters has arrived yet. */
  loading: boolean;
  /** Failure of the last list fetch, until one succeeds or asks for another list. */
  loadError: string | null;
  /**
   * Failure of the last action (create, archive, purge, restore).
   * A list refetch leaves it alone — `project_changed` refetches at any
   * time, and would wipe the message before it is read (AC-762).
   */
  error: string | null;
  /**
   * Whether the list should include archived (soft-deleted) projects.
   * Default `false` — archived rows are hidden. Toggled by the
   * "Archivierte einblenden" checkbox in the management toolbar (AC-492).
   */
  showArchived: boolean;
  /**
   * Mitarbeiter filter — selected worker user-ids (OR semantics) and
   * the "Nicht zugewiesen" branch flag. Both are read by `fetchProjects`
   * at request time so a sort/search change while the filter is set
   * keeps the same selection in effect.
   */
  assignedWorkerIds: string[];
  includeUnassigned: boolean;
  /**
   * Toolbar search and column sort. Lifted into the store (same shape
   * as `showArchived` / `assignedWorkerIds`) so background refetches —
   * SSE `project_changed`, post-mutation refresh from `createProject`,
   * etc. — keep the user's view intact instead of clobbering it with
   * the default-ordered, unsearched list. `sortBy: null` means "no
   * explicit sort"; the server returns its historical default order.
   */
  search: string;
  sortBy: ProjectSortKey | null;
  sortDir: SortDir;

  fetchProjects: () => Promise<void>;
  /** Projects matching `search`, archived ones included; `null` when the
   * lookup failed, so a caller never mistakes a failure for no match. */
  searchProjects: (search: string) => Promise<Project[] | null>;
  /** The next project number (data-model.md §5.1); `null` when there is none
   * or the lookup failed: the user then types one. */
  fetchNextNumber: () => Promise<string | null>;
  fetchCustomers: () => Promise<void>;
  fetchWorkers: () => Promise<void>;
  setShowArchived: (v: boolean) => void;
  setAssignedWorkerIds: (ids: string[]) => void;
  setIncludeUnassigned: (v: boolean) => void;
  setSearch: (v: string) => void;
  setSort: (by: ProjectSortKey | null, dir: SortDir) => void;
  createProject: (data: {
    id?: string;
    number: string;
    title: string;
    customerId: string;
    /**
     * Baustelle (work-site) address. `null` (or omitted) inherits the
     * customer's billing address via the fallback rule. See
     * data-model.md §5.1, AC-483 / AC-484.
     */
    siteAddress?: Address | null;
  }) => Promise<CreateProjectOutcome>;
  deleteProject: (id: string) => Promise<boolean>;
  /**
   * Hard-delete an archived project (AC-502, AC-503, AC-576). Returns:
   *   - true on 204 success (row removed from local state)
   *   - true on 404 — treat as "already gone", remove locally, no error
   *   - false on 409 (not archived) / 403 — surfaces server message
   */
  purgeProject: (id: string) => Promise<boolean>;
  /** Restore an archived project — flips deleted=true back to false. */
  restoreProject: (id: string) => Promise<boolean>;
  clearError: () => void;
}

type ListView = Pick<
  ProjectManagementState,
  'showArchived' | 'assignedWorkerIds' | 'includeUnassigned' | 'search' | 'sortBy' | 'sortDir'
>;

/** The request for that view; `undefined` for the default one. */
function listParams(view: ListView): Parameters<typeof projectApi.list>[0] {
  const { showArchived, assignedWorkerIds, includeUnassigned, search, sortBy, sortDir } = view;
  // Trimmed: a whitespace-only query is none.
  const trimmedSearch = search.trim();
  const params = {
    ...(trimmedSearch && { search: trimmedSearch }),
    ...(showArchived && { includeArchived: true }),
    ...(assignedWorkerIds.length > 0 && { assignedWorkerIds }),
    ...(includeUnassigned && { includeUnassigned: true }),
    ...(sortBy && { sortBy, sortDir }),
  };
  return Object.keys(params).length ? params : undefined;
}

export const useProjectManagementStore = create<ProjectManagementState>((set, get) => ({
  projects: [],
  customers: [],
  customersLoading: false,
  customersError: null,
  workers: [],
  loading: true,
  loadError: null,
  error: null,
  showArchived: false,
  assignedWorkerIds: [],
  includeUnassigned: false,
  search: '',
  sortBy: null,
  sortDir: 'asc',

  fetchProjects: async () => {
    const question = () => JSON.stringify(listParams(get())) ?? '';
    // A reload of the same list must not hide what is known about it.
    if (question() !== lastAsked) set({ loading: true, loadError: null });
    lastAsked = question();
    const isUsable = listAnswers('projects', question);
    const result = await projectApi.list(listParams(get()));
    if (!isUsable()) return;

    if (!result.ok) {
      if (result.sessionExpired) {
        handleSessionExpired();
        return;
      }
      set({ loading: false, loadError: result.error.message });
      return;
    }

    set({ projects: result.data.data, loading: false, loadError: null });
  },

  setShowArchived: (v: boolean) => {
    set({ showArchived: v });
  },

  setAssignedWorkerIds: (ids: string[]) => {
    set({ assignedWorkerIds: ids });
  },

  setIncludeUnassigned: (v: boolean) => {
    set({ includeUnassigned: v });
  },

  setSearch: (v: string) => {
    set({ search: v });
  },

  setSort: (by, dir) => {
    set({ sortBy: by, sortDir: dir });
  },

  fetchWorkers: async () => {
    const result = await workerApi.list();
    if (!result.ok) {
      if (result.sessionExpired) handleSessionExpired();
      return;
    }
    set({ workers: result.data.data });
  },

  fetchCustomers: async () => {
    set({ customersLoading: true, customersError: null });
    const result = await customerApi.list();
    if (!result.ok) {
      if (result.sessionExpired) {
        handleSessionExpired();
        return;
      }
      set({ customersLoading: false, customersError: result.error.message });
      return;
    }
    set({ customers: result.data.customers, customersLoading: false });
  },

  searchProjects: async (search) => {
    const trimmed = search.trim();
    if (!trimmed) return [];
    // Numbers are unique across all projects, so the create form's check
    // must see archived ones too (AC-815).
    const result = await projectApi.list({ search: trimmed, includeArchived: true });
    if (!result.ok) {
      if (result.sessionExpired) handleSessionExpired();
      return null;
    }
    return result.data.data;
  },

  fetchNextNumber: async () => {
    const result = await projectApi.nextNumber();
    if (!result.ok) {
      if (result.sessionExpired) handleSessionExpired();
      return null;
    }
    return result.data.number;
  },

  createProject: async (data) => {
    set({ error: null });
    const result = await projectApi.create(data);

    if (!result.ok) {
      if (result.sessionExpired) {
        handleSessionExpired();
        return { status: 'error' };
      }
      if (result.error.code === 'IDEMPOTENCY_CONFLICT') {
        await get().fetchProjects();
        useProjectStore.getState().fetchProjects();
        // Set after the refetch, or the still-open form shows it too.
        set({ error: result.error.message });
        return { status: 'conflict' };
      }
      set({ error: result.error.message });
      return { status: isNumberTaken(result.error) ? 'number_taken' : 'error' };
    }

    // Refetch management list and also refresh the kanban store
    await get().fetchProjects();
    useProjectStore.getState().fetchProjects();
    return { status: 'ok' };
  },

  deleteProject: async (id) => {
    set({ error: null });
    const result = await projectApi.delete(id);

    if (!result.ok) {
      if (result.sessionExpired) {
        handleSessionExpired();
        return false;
      }
      set({ error: result.error.message });
      return false;
    }

    // Archive is a soft-delete. When the user has "Archivierte einblenden"
    // on, keep the row visible with its archived state flipped so the UI
    // matches a fresh fetch; when off, drop it from the local list.
    set((s) => ({
      projects: s.showArchived
        ? s.projects.map((p) => (p.id === id ? { ...p, deleted: true } : p))
        : s.projects.filter((p) => p.id !== id),
    }));
    reloadAfterOwnChange();
    return true;
  },

  purgeProject: async (id) => {
    set({ error: null });
    const result = await projectApi.purge(id);

    if (!result.ok) {
      if (result.sessionExpired) {
        handleSessionExpired();
        return false;
      }
      // 404 on purge is a race — another client just removed the row, or
      // the local list is stale. Either way the user's intent ("make it
      // go away") is satisfied; drop the row locally and succeed.
      if (result.category === 'not_found') {
        set((s) => ({
          projects: s.projects.filter((p) => p.id !== id),
        }));
        reloadAfterOwnChange();
        return true;
      }
      // 409 CONFLICT (not archived) and 403 NOT_PERMITTED surface the
      // server's German message to the user.
      set({ error: result.error.message });
      return false;
    }

    set((s) => ({
      projects: s.projects.filter((p) => p.id !== id),
    }));
    reloadAfterOwnChange();
    // Defence in depth alongside the SSE roundtrip — the server emits
    // `storage_usage_changed` post-commit when the purge cascade moved
    // bytes (AC-833), but if the channel is unhealthy (proxy issue,
    // dropped reconnect) the actor's Footer badge / DatenView row stays
    // current via this same-tab refresh. Mirrors attachmentStore.
    void useStorageUsageStore.getState().refresh();
    return true;
  },

  restoreProject: async (id) => {
    set({ error: null });
    const result = await projectApi.restore(id);

    if (!result.ok) {
      if (result.sessionExpired) {
        handleSessionExpired();
        return false;
      }
      set({ error: result.error.message });
      return false;
    }

    // Server returns the now-active project body — write it through both
    // stores so the read-only preview flips back to editable without a
    // refetch round-trip.
    set((s) => ({
      projects: s.projects.map((p) => (p.id === id ? result.data : p)),
    }));
    reloadAfterOwnChange();
    return true;
  },

  clearError: () => set({ error: null }),
}));
