/**
 * Single source of truth for byte rendering across the Footer storage
 * badge ([ui/index.md §8.1.2]), the DatenView storage row
 * ([ui/daten.md §8.11.3]), and the Export / Import progress readouts.
 *
 * Contract pinned by AC-451:
 *   - Power-of-1024 thresholds at every tier break.
 *   - Integer precision at the B and KB tiers.
 *   - Two decimals after a German decimal comma at the MB and GB tiers
 *     (`.toFixed(2)` — preserves the trailing zero so 1.5 MB renders as
 *     `1,50 MB`).
 *   - Pure / locale-insensitive: no `Intl.NumberFormat`, no `Date.now()`.
 *     The comma is hard-coded, so output does not depend on the runner.
 *   - A unit is chosen after rounding: a value that rounds to 1024 of a
 *     unit is shown in the next one (`1,00 MB`, not `1024 KB`). GB is the
 *     largest unit, so 1 TiB shows as `1024,00 GB`.
 */
const UNIT = 1024;

export function formatBytes(bytes: number): string {
  if (bytes < UNIT) return `${bytes} B`;
  const kb = Math.round(bytes / UNIT);
  if (kb < UNIT) return `${kb} KB`;
  const mb = (bytes / UNIT ** 2).toFixed(2);
  if (Number(mb) < UNIT) return `${decimalComma(mb)} MB`;
  return `${decimalComma((bytes / UNIT ** 3).toFixed(2))} GB`;
}

function decimalComma(value: string): string {
  return value.replace('.', ',');
}
