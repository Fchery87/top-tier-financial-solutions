import { afterEach, describe, expect, it, vi } from 'vitest';
import { localToday, sentAtFor } from '@/lib/disputes/sent-date';

describe('the stored time of a send date', () => {
  afterEach(() => vi.useRealTimers());

  it('stores an earlier day at noon UTC, which is that day in New York', () => {
    expect(sentAtFor('2026-10-05')).toBe('2026-10-05T12:00:00.000Z');
  });

  it('stores today, or no date, as now', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-22T17:00:00.000Z'));
    expect(sentAtFor('')).toBe('2026-12-22T17:00:00.000Z');
    expect(sentAtFor(localToday())).toBe('2026-12-22T17:00:00.000Z');
  });
});
