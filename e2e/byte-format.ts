import { expect } from '@playwright/test';

export const KIB = 1024;

const BYTE_TIERS = [
  { unit: 'B', size: 1, decimals: 0 },
  { unit: 'KB', size: KIB, decimals: 0 },
  { unit: 'MB', size: KIB ** 2, decimals: 2 },
  { unit: 'GB', size: KIB ** 3, decimals: 2 },
] as const;

/**
 * Checks a shown byte count against its live value: powers of 1024, B and KB
 * whole, MB and GB with two decimals after a comma. The rounding mode is left
 * open, so the shown value may be off by less than one displayed step.
 */
export function expectByteText(text: string, bytes: number): void {
  const tier = [...BYTE_TIERS].reverse().find((t) => bytes >= t.size) ?? BYTE_TIERS[0];
  const pattern = tier.decimals === 0 ? /^(\d+) (\w+)$/ : /^(\d+,\d{2}) (\w+)$/;
  const match = text.trim().match(pattern);
  const what = `"${text}" for ${bytes} bytes`;
  expect(match, what).not.toBeNull();
  expect(match![2], what).toBe(tier.unit);
  const shown = Number(match![1].replace(',', '.')) * tier.size;
  expect(Math.abs(shown - bytes), what).toBeLessThan(tier.size / 10 ** tier.decimals);
}
