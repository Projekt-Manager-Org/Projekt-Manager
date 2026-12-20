/**
 * Text ↔ number for input fields that hold a decimal number (AC-821).
 *
 * `12.500` is a German 12500, while `12.50` can only be a decimal point —
 * some phone keypads offer no comma.
 */

import { formatDecimal } from '@/domain/money';

/** Dots group the whole part in threes; a comma may follow. */
const GROUPED = /^-?[1-9]\d{0,2}(\.\d{3})+(,\d*)?$/;
/** No grouping: a comma or a single dot is the decimal separator. */
const PLAIN = /^-?(\d+([.,]\d*)?|[.,]\d+)$/;

/** The number `text` stands for, or `null` when it is not a number. */
export function parseDecimalInput(text: string): number | null {
  const digits = text.replace(/€\s*$/, '').trim();
  let plain: string;
  if (GROUPED.test(digits)) plain = digits.replaceAll('.', '');
  else if (PLAIN.test(digits)) plain = digits;
  else return null;
  const value = Number(plain.replace(',', '.'));
  return Number.isFinite(value) ? value : null;
}

/** `value` as `parseDecimalInput` reads it back, unrounded. */
export function decimalInputValue(value: number): string {
  return formatDecimal(value, 0).replace('.', ',');
}
