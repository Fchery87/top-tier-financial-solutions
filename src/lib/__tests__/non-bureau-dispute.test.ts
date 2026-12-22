import { isInvalidDunningNoticeDate } from '@/lib/non-bureau-dispute';
import { describe, expect, it, vi } from 'vitest';
import {
  creditorAddressSchema,
  dunningWindowNotice,
  formatRecipientAddress,
  isCompleteRecipientAddress,
  nonBureauStrategy,
} from '@/lib/non-bureau-dispute';

const address = {
  normalizedName: 'Example Collector',
  entityType: 'collector' as const,
  street: '100 Main St',
  city: 'Albany',
  state: 'NY',
  zip: '12207',
  notes: null,
};

describe('non-bureau dispute policy', () => {
  it('validates state and ZIP and formats a complete address', () => {
    expect(creditorAddressSchema.safeParse(address).success).toBe(true);
    expect(creditorAddressSchema.safeParse({ ...address, state: 'New York' }).success).toBe(false);
    expect(creditorAddressSchema.safeParse({ ...address, zip: '12' }).success).toBe(false);
    expect(isCompleteRecipientAddress(address)).toBe(true);
    expect(formatRecipientAddress('Example Collector', address)).toContain('Albany, NY 12207');
  });

  it.each(['debt_validation', 'goodwill', 'pay_for_delete', 'cease_desist', 'direct_dispute'])(
    'has a distinct strategy for %s',
    methodology => {
      const strategy = nonBureauStrategy(methodology, '2026-01-01')!;
      expect(strategy.length).toBeGreaterThan(40);
      expect(strategy).not.toContain('reinvestigation');
      expect(strategy).not.toContain('method of verification');
      expect(strategy).not.toContain('623(a)(8)');
    },
  );

  it('surfaces an elapsed dunning window notice', () => {
    expect(dunningWindowNotice('2026-01-01', new Date('2026-02-15'))).toContain('30-day FDCPA validation window has elapsed');
    expect(dunningWindowNotice('2026-02-01', new Date('2026-02-15'))).toBeNull();
  });
});

describe('dunning notice date in the future', () => {
  it('is invalid after the New York business date, and today is allowed', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-22T04:00:00.000Z'));
    expect(isInvalidDunningNoticeDate('2026-12-22')).toBe(true);
    expect(isInvalidDunningNoticeDate('2026-12-21')).toBe(false);
    vi.useRealTimers();
  });
});
