/**
 * Cross-project invoice list state (ui/invoices.md §8.16.1).
 *
 * Distinct from `invoiceStore.ts` which is per-project. The standalone
 * `/rechnungen` view has its own filters (year / status / search) and
 * its own paging — coupling the two stores would force one
 * surface's mutations to invalidate the other's cache.
 *
 * Paging: every request asks for the list from its first row on. A live
 * update asks for as many rows as the user has asked for (AC-967),
 * `fetchMore()` for one page more, and another filter starts at one page
 * again. So each answer is a whole list, and none has to be matched to rows
 * loaded earlier, which a change by somebody else may have shifted.
 */

import { create } from 'zustand';
import { invoicesApi, type ExportInvoicesBody, type ListInvoicesParams } from '@/api/client';
import { STRINGS } from '@/config/strings';
import { INVOICE_LIST_MAX, type Invoice, type InvoiceStatus } from '@/domain/invoice';
import { createAnswerOrder } from './answerOrder';
import { handleSessionExpired } from './sessionExpired';

export const INVOICE_LIST_PAGE_SIZE = 50;

const listAnswers = createAnswerOrder();

/** The filters of the last `fetch`. */
let lastAsked = '';

export interface InvoiceListFilters {
  /** Calendar year of `issueDate` (drafts excluded by the year filter server-side). */
  year: number | null;
  status: InvoiceStatus | null;
  /** Free-text — substring match on `number` and recipient name (server-side). */
  search: string;
  /**
   * URL-driven project filter — set by the per-project block's
   * `Alle Rechnungen anzeigen` cross-link (ui/project-detail.md §8.15.11).
   * Not exposed as a user-facing widget; the chip on the toolbar is a
   * read-only indicator that the URL carries `?projectId=…`.
   */
  projectId: string | null;
}

interface InvoiceListState {
  filters: InvoiceListFilters;
  invoices: Invoice[];
  total: number;
  /** Rows the user has asked for under the current filters. */
  wanted: number;
  /** No list for the current filters has arrived yet, or a further page is loading. */
  loading: boolean;
  /** Failure of the last request, until one succeeds or asks for another list. */
  error: string | null;
  /** The user has opened the list: from then on live updates reload it. */
  requested: boolean;
  /**
   * Immediate (un-debounced) search-input value. The visible field on
   * the filter bar reads/writes this; a debounce in the view promotes
   * it to `filters.search` after 250 ms of idle. Lifted into the store
   * so `resetFilters()` can clear both atomically — a React-local
   * mirror would re-commit its stale value via the debounce after the
   * filter was reset.
   */
  searchDraft: string;
  /** IDs of invoices currently ticked for bulk export. Cleared on every
   *  filter change (the visible set can shift, leaving stale checks). */
  selectedIds: ReadonlySet<string>;
  /** True while `exportZip()` is in flight. Drives the button label. */
  exporting: boolean;
  /** Last export error, or `null`. Cleared on the next export attempt. */
  exportError: string | null;
  /**
   * Distinct issue-date years across the caller's scope. Source for
   * the filter dropdown. Independent of the active filter (otherwise
   * selecting year=N would collapse the dropdown to just N). Populated
   * by `fetchYears()` once on mount and on SSE invalidation.
   */
  availableYears: readonly number[];

  setFilter: <K extends keyof InvoiceListFilters>(key: K, value: InvoiceListFilters[K]) => void;
  setSearchDraft: (value: string) => void;
  /** Load the list for the current filters; a reload keeps its length. */
  fetch: () => Promise<void>;
  /** Load the list with one more page. */
  fetchMore: () => Promise<void>;
  fetchYears: () => Promise<void>;
  /** Reset every filter (year, status, search, searchDraft) to its
   *  default. The URL-driven `projectId` is not touched here — the
   *  caller strips it from the URL when needed. */
  resetFilters: () => void;
  toggleSelection: (id: string) => void;
  clearSelection: () => void;
  /** Replace the selection with the given ids (caller filters drafts out). */
  setSelection: (ids: readonly string[]) => void;
  /**
   * Trigger the bulk-export download. Uses the current selection when
   * non-empty, falls back to the current filter when empty (drafts
   * excluded server-side). Returns the result so the view can drive the
   * actual download side-effect (Blob → anchor click).
   */
  exportZip: () => Promise<{ ok: true; blob: Blob; filename: string } | { ok: false }>;
}

function buildParams(filters: InvoiceListFilters): ListInvoicesParams {
  const params: ListInvoicesParams = {};
  if (filters.year !== null) params.year = filters.year;
  if (filters.status !== null) params.status = filters.status;
  if (filters.projectId !== null) params.projectId = filters.projectId;
  const trimmed = filters.search.trim();
  if (trimmed.length > 0) params.search = trimmed;
  return params;
}

/** What the list shows now: the filters, without the number of rows. */
const question = (): string => JSON.stringify(buildParams(useInvoiceListStore.getState().filters));

/**
 * The first `count` rows. Beyond `INVOICE_LIST_MAX` it takes several requests;
 * each asks for the last known row again. If that row is not where it was, a
 * row was added, removed or moved in between: start over, or one would be
 * missing or listed twice.
 */
async function listFirst(
  count: number,
  params: ListInvoicesParams,
): ReturnType<typeof invoicesApi.list> {
  let rows: Invoice[] = [];
  for (;;) {
    const offset = Math.max(rows.length - 1, 0);
    const limit = Math.min(count - offset, INVOICE_LIST_MAX);
    const result = await invoicesApi.list({ ...params, offset, limit });
    if (!result.ok) return result;
    const page = result.data.data;
    if (rows.length > 0 && page[0]?.id !== rows.at(-1)!.id) {
      rows = [];
      continue;
    }
    rows = [...rows.slice(0, offset), ...page];
    if (page.length < limit || rows.length >= count) {
      return { ok: true, data: { data: rows, total: result.data.total } };
    }
  }
}

export const useInvoiceListStore = create<InvoiceListState>((set, get) => ({
  filters: { year: null, status: null, search: '', projectId: null },
  invoices: [],
  total: 0,
  wanted: INVOICE_LIST_PAGE_SIZE,
  loading: true,
  error: null,
  requested: false,
  searchDraft: '',
  selectedIds: new Set<string>(),
  exporting: false,
  exportError: null,
  availableYears: [],

  setFilter: (key, value) => {
    // Clear selection on every filter change — the visible set can
    // shift, and leaving stale checks would silently extend exports
    // beyond what the user sees. Also clear any stale export error.
    set((s) => ({
      filters: { ...s.filters, [key]: value },
      selectedIds: new Set(),
      exportError: null,
    }));
  },

  setSearchDraft: (value) => {
    set({ searchDraft: value });
  },

  toggleSelection: (id) => {
    set((s) => {
      const next = new Set(s.selectedIds);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return { selectedIds: next };
    });
  },

  clearSelection: () => {
    set({ selectedIds: new Set() });
  },

  setSelection: (ids) => {
    set({ selectedIds: new Set(ids) });
  },

  resetFilters: () => {
    set((s) => ({
      filters: { ...s.filters, year: null, status: null, search: '' },
      searchDraft: '',
      selectedIds: new Set(),
      exportError: null,
    }));
  },

  fetchYears: async () => {
    const result = await invoicesApi.listYears();
    if (!result.ok) {
      if (result.sessionExpired) handleSessionExpired();
      return;
    }
    set({ availableYears: result.data.years });
  },

  fetch: async () => {
    // A reload of the same list must not hide what is known about it.
    if (question() !== lastAsked) {
      set({ loading: true, error: null, wanted: INVOICE_LIST_PAGE_SIZE });
    }
    lastAsked = question();
    set({ requested: true });
    const isUsable = listAnswers('invoices', question);
    const result = await listFirst(get().wanted, buildParams(get().filters));
    if (!isUsable()) return;
    if (!result.ok) {
      if (result.sessionExpired) {
        handleSessionExpired();
        return;
      }
      set({ loading: false, error: result.error.message });
      return;
    }
    set({
      invoices: result.data.data,
      total: result.data.total,
      loading: false,
      error: null,
    });
  },

  fetchMore: async () => {
    const { invoices, total, loading } = get();
    if (loading) return;
    if (invoices.length >= total) return;
    set({ loading: true, error: null, wanted: invoices.length + INVOICE_LIST_PAGE_SIZE });
    await get().fetch();
  },

  exportZip: async () => {
    const { selectedIds, filters, exporting } = get();
    if (exporting) return { ok: false as const };
    set({ exporting: true, exportError: null });
    const body: ExportInvoicesBody =
      selectedIds.size > 0
        ? { ids: Array.from(selectedIds) }
        : {
            filter: {
              ...(filters.year !== null ? { year: filters.year } : {}),
              ...(filters.status !== null ? { status: filters.status } : {}),
              ...(filters.projectId !== null ? { projectId: filters.projectId } : {}),
              ...(filters.search.trim().length > 0 ? { search: filters.search.trim() } : {}),
            },
          };
    const result = await invoicesApi.exportZip(body);
    if (!result.ok) {
      if (result.sessionExpired) {
        handleSessionExpired();
        set({ exporting: false });
        return { ok: false as const };
      }
      set({ exporting: false, exportError: result.error.message || STRINGS.invoices.exportFailed });
      return { ok: false as const };
    }
    set({ exporting: false, selectedIds: new Set() });
    return { ok: true as const, blob: result.data.blob, filename: result.data.filename };
  },
}));
