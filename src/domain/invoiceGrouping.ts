/**
 * Client-side ordering helper for the Storno-sibling display rule
 * (ui/invoices.md §8.16.1). Both the per-project block and the
 * cross-project list view consume this so the visual grouping stays
 * identical across surfaces.
 *
 * The server returns rows by `issueDate DESC, createdAt DESC` — for an
 * original + Storno issued on the same day, that puts the Storno (newer
 * createdAt) ABOVE the original; the spec wants the inverse, with the
 * Storno visually subordinated UNDER its `cancellationOf` original.
 *
 * Algorithm: emit each row in input order, followed by the Stornos that
 * reference it. A Storno whose original is not among the rows keeps its own
 * place: the original may be filtered out (`Ausgestellt` hides cancelled
 * ones) or sit on a page not loaded yet.
 */

import type { Invoice } from './invoice';

export function orderInvoicesWithStornoGrouping(invoices: readonly Invoice[]): Invoice[] {
  const ids = new Set(invoices.map((inv) => inv.id));
  const seen = new Set<string>();
  const result: Invoice[] = [];
  for (const inv of invoices) {
    if (seen.has(inv.id)) continue;
    if (inv.cancellationOf && ids.has(inv.cancellationOf)) continue;
    result.push(inv);
    seen.add(inv.id);
    for (const sibling of invoices) {
      if (sibling.cancellationOf === inv.id && !seen.has(sibling.id)) {
        result.push(sibling);
        seen.add(sibling.id);
      }
    }
  }
  return result;
}
