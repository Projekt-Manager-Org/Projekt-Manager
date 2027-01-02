/**
 * Cross-cutting subscription that refreshes every invoice store on
 * every `invoice_changed` SSE frame (ADR-0025, ADR-0026).
 *
 * Three stores ride this channel:
 *   - `useInvoiceStore` — per-project cache, keyed by `projectId`. The
 *     SSE event carries no payload (ADR-0025 —
 *     invalidation hint only), so the handler refreshes every project
 *     the user has already loaded.
 *   - `useInvoiceListStore` — cross-project list view. Refreshed only
 *     once `requested` — the user has visited `/rechnungen` at least
 *     once; this keeps an idle login from issuing a list query the user
 *     hasn't asked for.
 *   - `useInvoiceDetailStore` — per-id viewer cache (AC-833,
 *     AC-720). Every id the user has already loaded gets refetched;
 *     the store keeps a cached invoice on screen meanwhile, so an open
 *     `Stornorechnung` confirmation keeps its input.
 *
 * Auth lifetime is the correct boundary; the auth-gated `useEffect`
 * in `App.tsx` is the only correct entry point (same reasoning as
 * `projectSseSubscription.ts`).
 */

import { useInvoiceStore } from './invoiceStore';
import { useInvoiceListStore } from './invoiceListStore';
import { useInvoiceDetailStore } from './invoiceDetailStore';
import { INVOICE_CHANGED } from '@/config/sseEvents';
import { onSseEvent } from '@/sse/client';

export function subscribeInvoiceStoreToSse(): () => void {
  return onSseEvent(INVOICE_CHANGED, () => {
    const { byProject, fetchByProject } = useInvoiceStore.getState();
    const list = useInvoiceListStore.getState();
    return Promise.all([
      ...Object.keys(byProject).map((id) => fetchByProject(id)),
      // The year-filter dropdown source can shift too — a fresh
      // issuance might introduce a previously-empty year.
      ...(list.requested ? [list.fetch(), list.fetchYears()] : []),
      useInvoiceDetailStore.getState().refreshAll(),
    ]);
  });
}
