import { describe, expect, it } from 'vitest';
import { parseDateRange } from './dates.js';

describe('preview date range', () => {
  it('uses inclusive/exclusive UTC boundaries, including leap days', () => {
    expect(parseDateRange('2024-02-29', '2024-03-01')).toEqual({
      from: '2024-02-29',
      to: '2024-03-01',
      gte: 1709164800,
      lt: 1709251200,
    });
  });

  it.each([
    ['2025-02-29', '2025-03-01'],
    ['2026-04-31', '2026-05-02'],
    ['2026-1-01', '2026-02-01'],
    ['2026-01-01T00:00:00Z', '2026-02-01'],
    ['2026-01-01', 'invalid'],
    ['2026-01-01', '2026-01-01'],
    ['2026-02-01', '2026-01-01'],
  ])('rejects invalid or non-positive range %s to %s', (from, to) => {
    expect(() => parseDateRange(from, to)).toThrow(/date|range/i);
  });
});
