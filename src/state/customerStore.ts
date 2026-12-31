/**
 * Customer data state — list, create, update.
 *
 * Follows the same pattern as projectStore: all API communication via
 * the centralized client, session expiry delegated to authStore.
 */

import { create } from 'zustand';
import type { Customer } from '@/domain/types';
import { customerApi, type CustomerSortKey, type SortDir } from '@/api/client';
import { STRINGS } from '@/config/strings';
import { createAnswerOrder } from './answerOrder';
import { useAuthStore } from './authStore';
import { handleSessionExpired } from './sessionExpired';
import { useStorageUsageStore } from './storageUsageStore';

// Re-export the sort-key/direction types so UI components reach them
// through the state layer (the API client is off-limits to UI per
// ESLint `no-restricted-imports`).
export type { CustomerSortKey, SortDir };

const listAnswers = createAnswerOrder();

/** Call once the store shows a confirmed change of this user (see `createAnswerOrder`). */
function reloadAfterOwnChange(): void {
  // Confirmed after the sign-out: a request would only report an expired session.
  if (!useAuthStore.getState().authUser) return;
  listAnswers('customers')();
  void useCustomerStore.getState().fetchCustomers();
}

/**
 * Result of `createCustomer`. `'ok'` — row committed (fresh or idempotent
 * replay). `'error'` — generic failure; caller keeps the form open. `'conflict'`
 * — server returned IDEMPOTENCY_CONFLICT; the same client id was already used
 * with a different body, so the form instance is unrecoverable. The caller
 * should close the form and refresh the list.
 */
export type CreateCustomerOutcome = { status: 'ok' } | { status: 'error' } | { status: 'conflict' };

/**
 * Result of `fetchCustomerDetail` — the customer with its archived-project
 * count, from `GET /api/customers/:id`. `null` signals the store already wrote
 * a user-facing error message (or a session-expired redirect has been
 * triggered). The caller should abort its flow when null comes back.
 */
export type CustomerDetail = Customer & {
  archivedProjectCount: number;
};

/** Outcome of `updateCustomer`. */
export type CustomerUpdateOutcome =
  { status: 'ok' } | { status: 'conflict'; customer: Customer } | { status: 'failed' };

interface CustomerState {
  customers: Customer[];
  total: number;
  loading: boolean;
  /** Failure of the last list fetch; the next fetch clears it (AC-872). */
  loadError: string | null;
  /** Failure of the last action. */
  error: string | null;
  /**
   * Toolbar search and column sort. Lifted into the store so background
   * refetches — e.g. `createCustomer`'s post-commit refresh — keep the
   * user's view intact instead of resetting to default-order unfiltered.
   * `sortBy` defaults to `'name'` and `sortDir` to `'asc'` to match the
   * baseline established at mount.
   */
  search: string;
  sortBy: CustomerSortKey;
  sortDir: SortDir;

  fetchCustomers: () => Promise<void>;
  fetchCustomerDetail: (id: string) => Promise<CustomerDetail | null>;
  searchCustomers: (search: string) => Promise<Customer[]>;
  setSearch: (v: string) => void;
  setSort: (by: CustomerSortKey, dir: SortDir) => void;
  createCustomer: (data: {
    id?: string;
    name: string;
    phone?: string | null;
    email?: string | null;
    address?: { street: string; zip: string; city: string } | null;
    ustId?: string | null;
    notes?: string | null;
  }) => Promise<CreateCustomerOutcome>;
  /**
   * Update from an edit that started at `startVersion` (AC-379).
   * `'conflict'` carries the refetched customer; `error` holds the message.
   */
  updateCustomer: (
    id: string,
    startVersion: number,
    data: {
      name?: string;
      phone?: string | null;
      email?: string | null;
      address?: { street: string; zip: string; city: string } | null;
      ustId?: string | null;
      notes?: string | null;
    },
  ) => Promise<CustomerUpdateOutcome>;
  deleteCustomer: (id: string) => Promise<boolean>;
  clearError: () => void;
}

/** The request for the current search and sort. */
function listParams({ search, sortBy, sortDir }: CustomerState) {
  // Trimmed: a whitespace-only query is none (mirrors `searchCustomers`).
  const trimmedSearch = search.trim();
  return { sortBy, sortDir, ...(trimmedSearch && { search: trimmedSearch }) };
}

export const useCustomerStore = create<CustomerState>((set, get) => ({
  customers: [],
  total: 0,
  loading: true,
  loadError: null,
  error: null,
  search: '',
  sortBy: 'name',
  sortDir: 'asc',

  fetchCustomers: async () => {
    set({ loading: true, loadError: null });
    const params = listParams(get());
    const isUsable = listAnswers('customers', () => JSON.stringify(listParams(get())));
    const result = await customerApi.list(params);
    if (!isUsable()) return;

    if (!result.ok) {
      if (result.sessionExpired) {
        handleSessionExpired();
        return;
      }
      set({ loading: false, loadError: result.error.message });
      return;
    }

    set({
      customers: result.data.customers,
      total: result.data.total,
      loading: false,
      loadError: null,
    });
  },

  searchCustomers: async (search) => {
    const trimmed = search.trim();
    if (!trimmed) return [];
    const result = await customerApi.list({ search: trimmed });
    if (!result.ok) {
      if (result.sessionExpired) handleSessionExpired();
      return [];
    }
    return result.data.customers;
  },

  createCustomer: async (data) => {
    set({ error: null });
    const result = await customerApi.create(data);

    if (!result.ok) {
      if (result.sessionExpired) {
        handleSessionExpired();
        return { status: 'error' };
      }
      if (result.error.code === 'IDEMPOTENCY_CONFLICT') {
        // The underlying row already exists with a different body. Refresh
        // the list so the user sees what's there, then signal the caller
        // to close its form (the form instance cannot be safely retried).
        await get().fetchCustomers();
        // Set after the refetch, or the still-open form shows it too.
        set({ error: result.error.message });
        return { status: 'conflict' };
      }
      set({ error: result.error.message });
      return { status: 'error' };
    }

    // Refetch to get consistent list
    await get().fetchCustomers();
    return { status: 'ok' };
  },

  updateCustomer: async (id, startVersion, data) => {
    set({ error: null });
    const result = await customerApi.update(id, startVersion, data);

    if (!result.ok) {
      if (result.sessionExpired) {
        handleSessionExpired();
        return { status: 'failed' };
      }
      if (result.error.code === 'VERSION_CONFLICT') {
        const fresh = await customerApi.get(id);
        if (fresh.ok) {
          set((s) => ({
            customers: s.customers.map((c) => (c.id === id ? fresh.data : c)),
            error: STRINGS.errors.changedMeanwhile,
          }));
          return { status: 'conflict', customer: fresh.data };
        }
        // The form shows no current values: the message would ask to check them.
        set({ error: STRINGS.errors.mutationFailed });
        return { status: 'failed' };
      }
      set({ error: result.error.message });
      return { status: 'failed' };
    }

    // Update in-place
    set((s) => ({
      customers: s.customers.map((c) => (c.id === id ? result.data : c)),
    }));
    reloadAfterOwnChange();
    return { status: 'ok' };
  },

  deleteCustomer: async (id) => {
    set({ error: null });
    const result = await customerApi.delete(id);

    if (!result.ok) {
      if (result.sessionExpired) {
        handleSessionExpired();
        return false;
      }
      set({ error: result.error.message });
      return false;
    }

    set((s) => ({
      customers: s.customers.filter((c) => c.id !== id),
      total: s.total - 1,
    }));
    reloadAfterOwnChange();
    // Defence in depth alongside the SSE roundtrip — the server emits
    // `storage_usage_changed` post-commit when the atomic archived-
    // project purge cascade moved bytes (AC-833). The customer may
    // have had no archived projects (no event) or the SSE channel may
    // be unhealthy; this refresh keeps the actor's Footer badge /
    // DatenView row current either way. Cheap idempotent GET.
    void useStorageUsageStore.getState().refresh();
    return true;
  },

  fetchCustomerDetail: async (id) => {
    set({ error: null });
    const result = await customerApi.get(id);
    if (!result.ok) {
      if (result.sessionExpired) {
        handleSessionExpired();
        return null;
      }
      // Surface the error to the caller; the UI shows it via the store's
      // existing `error` channel. Do not fall back silently — callers
      // depend on this payload for destructive-flow warnings.
      set({ error: result.error.message });
      return null;
    }
    return result.data;
  },

  setSearch: (v: string) => {
    set({ search: v });
  },

  setSort: (by, dir) => {
    set({ sortBy: by, sortDir: dir });
  },

  clearError: () => set({ error: null }),
}));
