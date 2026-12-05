import { describe, expect, it } from 'vitest';
import { DEFAULT_NOTICE_HOLD_DAYS, HOLD_DAYS_MIN, holdExpiresAt } from '@/lib/payments/hold';

describe('holdExpiresAt', () => {
  it('adds whole days to the notice time', () => {
    expect(holdExpiresAt(new Date('2027-03-01T10:00:00.000Z'), 10).toISOString()).toBe('2027-03-11T10:00:00.000Z');
  });
  it('defaults to the legal floor', () => {
    expect(DEFAULT_NOTICE_HOLD_DAYS).toBe(10);
    expect(HOLD_DAYS_MIN).toBe(10);
  });
});
