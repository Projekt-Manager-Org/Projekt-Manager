import { describe, it, expect } from 'vitest';
import { decimalInputValue, parseDecimalInput } from '@/ui/utils/decimalInput';

describe('AC-821: decimal numbers in German notation', () => {
  it.each([
    // Comma: always the decimal separator.
    ['8500,5', 8500.5],
    ['8.500,00', 8500],
    ['1.234.567,89', 1234567.89],
    // Dots that group the whole part in threes: thousands separators.
    ['12.500', 12500],
    ['1.234.567', 1234567],
    ['-1.250,50', -1250.5],
    // Any other single dot: the decimal separator.
    ['12.50', 12.5],
    ['1234.567', 1234.567],
    ['0.125', 0.125],
    ['1.1255', 1.1255],
    // As the app displays an amount, no-break space included.
    ['8.500,00\u00a0€', 8500],
    [' 8500 ', 8500],
  ])('reads "%s" as %d', (text, expected) => {
    expect(parseDecimalInput(text)).toBe(expected);
  });

  it.each([
    '12abc',
    'abc',
    '',
    '€',
    '1.25.00',
    '12.50,5',
    '1.2500,00',
    '0.500.000',
    '1,250.00',
    '1,250,000',
    '1 250',
    '1e5',
    '9'.repeat(400),
  ])('does not read "%s"', (text) => {
    expect(parseDecimalInput(text)).toBeNull();
  });

  it.each([
    [8500, '8500'],
    [15000.5, '15000,5'],
    [1.125, '1,125'],
    [0.0000001, '0,0000001'],
    [1e21, '1000000000000000000000'],
  ])('shows %d as "%s", which reads back as the same number', (value, text) => {
    expect(decimalInputValue(value)).toBe(text);
    expect(parseDecimalInput(text)).toBe(value);
  });
});
