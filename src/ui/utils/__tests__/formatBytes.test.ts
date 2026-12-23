import { describe, it, expect } from 'vitest';
import { formatBytes } from '@/ui/utils/formatBytes';

describe('formatBytes', () => {
  it('#1133: moves a value that rounds to 1024 of a unit into the next unit', () => {
    // Largest values that stay, smallest that round up, last before the tier break.
    expect(formatBytes(1_048_063)).toBe('1023 KB');
    expect(formatBytes(1_048_064)).toBe('1,00 MB');
    expect(formatBytes(1_048_575)).toBe('1,00 MB');
    expect(formatBytes(1_073_736_581)).toBe('1023,99 MB');
    expect(formatBytes(1_073_736_582)).toBe('1,00 GB');
    expect(formatBytes(1_073_741_823)).toBe('1,00 GB');
  });
});
