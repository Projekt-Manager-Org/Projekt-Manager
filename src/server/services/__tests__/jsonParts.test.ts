import { describe, it, expect } from 'vitest';
import { jsonParts } from '../jsonParts.js';

describe('jsonParts', () => {
  it('#1548: joined, the parts are the text JSON.stringify gives, and no array is one part', () => {
    const value = {
      exported_at: '2026-04-01',
      empty: [],
      company: { address: { city: 'Köln' }, tags: ['a', { b: [] }] },
      rows: [
        { id: 1, notes: 'zwei\nZeilen "mit" \\ und \u2028', nested: { lines: [1, 2] } },
        { id: 2, notes: null, omitted: undefined },
        {},
      ],
      ids: ['x', 'y'],
      none: null,
    };
    const parts = [...jsonParts(value)];
    expect(parts.join('')).toBe(JSON.stringify(value, null, 2));
    expect(parts.some((part) => part.includes('"id": 1') && part.includes('"id": 2'))).toBe(false);
  });
});
