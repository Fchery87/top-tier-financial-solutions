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
    expect(dunningWindowNotice('2026-01-01', new Date('2026-02-15'))).toContain('More than 30 days have passed since the recorded collection notice date');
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

describe('the collection notice date', () => {
  it('counts New York calendar days', () => {
    // 11pm on December 30 and midnight on January 1 in New York.
    expect(dunningWindowNotice('2026-12-01', new Date('2026-12-31T04:00:00.000Z'))).toBeNull();
    expect(dunningWindowNotice(new Date('2026-12-01T00:00:00.000Z'), new Date('2027-01-01T05:00:00.000Z'))).toContain('More than 30 days');
    expect(dunningWindowNotice('2026-12-01', new Date('2027-01-01T04:00:00.000Z'))).toBeNull();
  });

  it('is measured from the notice date and claims no legal conclusion', () => {
    expect(dunningWindowNotice('2026-01-01', new Date('2026-06-01'))).not.toMatch(/elapsed|expired|validation window/);
  });

  it.each(['2026-11-01T00:00:00.000Z', '11/01/2026', '2026-02-30', '2026-11-1'])('must be a real YYYY-MM-DD date: %s', (value) => {
    expect(isInvalidDunningNoticeDate(value)).toBe(true);
  });

  it('accepts YYYY-MM-DD', () => {
    expect(isInvalidDunningNoticeDate('2026-11-01')).toBe(false);
  });
});
