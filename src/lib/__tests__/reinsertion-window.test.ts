import { describe, expect, it } from 'vitest';
import { isWithinReinsertionWindow } from '@/lib/reinsertion-window';

describe('isWithinReinsertionWindow', () => {
  const issued = new Date('2026-01-31T15:00:00Z');
  it('includes the last day of the window', () => {
    expect(isWithinReinsertionWindow(issued, new Date('2026-07-31T23:00:00Z'))).toBe(true);
  });
  it('excludes the day after', () => {
    expect(isWithinReinsertionWindow(issued, new Date('2026-08-01T00:00:00Z'))).toBe(false);
  });
  it('clamps to month end', () => {
    expect(isWithinReinsertionWindow(new Date('2026-08-31T00:00:00Z'), new Date('2027-02-28T12:00:00Z'))).toBe(true);
    expect(isWithinReinsertionWindow(new Date('2026-08-31T00:00:00Z'), new Date('2027-03-01T00:00:00Z'))).toBe(false);
  });
  it('excludes dates before issue', () => {
    expect(isWithinReinsertionWindow(issued, new Date('2026-01-30T00:00:00Z'))).toBe(false);
  });
});
