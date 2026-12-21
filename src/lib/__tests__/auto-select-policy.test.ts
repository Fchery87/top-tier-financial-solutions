import { describe, expect, it } from 'vitest';
import { analyzeNegativeItems } from '@/lib/ai-letter-generator';
import { isGenuinelyDisputable } from '@/lib/disputes/auto-select-policy';

const base = { id: 'i', creditorName: 'Acme Bank', bureau: 'experian', amount: 0, dateReported: '2026-01-01' };

function pick(item: Record<string, unknown>) {
  const [analysis] = analyzeNegativeItems([{ ...base, ...item } as Parameters<typeof analyzeNegativeItems>[0][number]]);
  return isGenuinelyDisputable(analysis, item as { accountStatus?: string; paymentStatus?: string });
}

describe('auto-select policy', () => {
  it('does not select a clean current account that has no findings, even though every item carries verification_required', () => {
    const [analysis] = analyzeNegativeItems([{ ...base, itemType: 'late_payment', accountStatus: 'current', paymentStatus: 'current', currentBalance: 0 } as Parameters<typeof analyzeNegativeItems>[0][number]]);
    expect(analysis.autoReasonCodes).toContain('verification_required');
    expect(analysis.metro2Violations).toEqual([]);
    expect(isGenuinelyDisputable(analysis, { accountStatus: 'current', paymentStatus: 'current' })).toBe(false);
  });

  it('selects a derogatory item', () => {
    expect(pick({ itemType: 'collection', accountStatus: 'collection', currentBalance: 500 })).toBe(true);
    expect(pick({ itemType: 'late_payment', accountStatus: 'open', paymentStatus: 'Past due 90 days' })).toBe(true);
  });

  it('selects an item whose data is objectively inconsistent', () => {
    expect(pick({ itemType: 'late_payment', accountStatus: 'paid', paymentStatus: 'current', currentBalance: 50000 })).toBe(true);
  });
});
