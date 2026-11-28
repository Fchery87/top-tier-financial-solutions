import { describe, expect, it } from 'vitest';
import { isNegativeAccountRow, planDetection, type DetectionFacts } from '@/lib/deletion-detection';

const baseline = {
  id: 'old-1', bureau: 'experian', creditorName: 'MIDLAND', originalCreditor: 'CAPITAL ONE', accountNumber: '****1234',
  accountType: 'collection', accountStatus: 'collection', dateOpened: new Date('2021-03-15'), balance: 120000, isNegative: true,
};
const facts = (overrides: Partial<DetectionFacts> = {}): DetectionFacts => ({
  proofReport: { id: 'r-2', bureau: 'combined', parseStatus: 'completed', parserReviewStatus: 'approved' },
  proofRows: [],
  candidates: [{ negativeItemId: 'n-1', disputeId: 'd-1', disputeRound: 1, bureau: 'experian', itemType: 'collection', baselineReportId: 'r-1', baseline }],
  existingIdentities: new Set(),
  prices: { deletion: { collection: 15000, other: 10000 } },
  ...overrides,
});
const unrelated = { id: 'x', bureau: 'transunion', creditorName: 'CHASE', originalCreditor: null, accountNumber: '****9999', accountType: 'credit_card', accountStatus: 'open', dateOpened: new Date('2015-01-01'), balance: 100, isNegative: false };

describe('planDetection', () => {
  it('plans a detected charge at the frozen collection price', () => {
    const plan = planDetection(facts());
    expect(plan.charges).toHaveLength(1);
    expect(plan.charges[0]).toMatchObject({ status: 'detected', amountCents: 15000, tradelineIdentity: 'experian|digits:1234|2021-03' });
    expect(JSON.parse(plan.charges[0].matchSignals)).toMatchObject({ kind: 'gone' });
  });

  it('skips everything when the report is not approved', () => {
    const plan = planDetection(facts({ proofReport: { id: 'r-2', bureau: 'combined', parseStatus: 'completed', parserReviewStatus: 'needs_review' } }));
    expect(plan.charges).toEqual([]);
    expect(plan.skipped[0].reason).toBe('report_not_approved');
  });

  it('skips when the parse did not complete', () => {
    const plan = planDetection(facts({ proofReport: { id: 'r-2', bureau: 'combined', parseStatus: 'failed', parserReviewStatus: 'approved' } }));
    expect(plan.skipped[0].reason).toBe('report_not_approved');
  });

  it('skips a bureau a single-bureau report does not cover', () => {
    const plan = planDetection(facts({ proofReport: { id: 'r-2', bureau: 'equifax', parseStatus: 'completed', parserReviewStatus: 'approved' } }));
    expect(plan.skipped[0].reason).toBe('bureau_not_covered');
  });

  it('treats a missing or unrecognized report bureau as covering nothing', () => {
    for (const bureau of [null, '', 'exp', 'mystery']) {
      const plan = planDetection(facts({ proofReport: { id: 'r-2', bureau, parseStatus: 'completed', parserReviewStatus: 'approved' } }));
      expect(plan.charges).toEqual([]);
      expect(plan.skipped[0].reason).toBe('bureau_not_covered');
    }
  });

  it('does not let a combined report prove absence on a bureau it parsed no rows for', () => {
    const plan = planDetection(facts({ proofRows: [unrelated] }));
    expect(plan.charges).toEqual([]);
    expect(plan.skipped[0].reason).toBe('bureau_not_covered');
  });

  it('detects on a combined report that parsed other rows for this bureau', () => {
    const plan = planDetection(facts({ proofRows: [{ ...unrelated, bureau: 'experian' }] }));
    expect(plan.charges[0].status).toBe('detected');
  });

  it('skips a tradeline that already has a live charge', () => {
    const plan = planDetection(facts({ existingIdentities: new Set(['experian|digits:1234|2021-03']) }));
    expect(plan.skipped[0].reason).toBe('already_charged');
  });

  it('plans one charge when two candidates share a tradeline', () => {
    const first = facts().candidates[0];
    const plan = planDetection(facts({ candidates: [first, { ...first, negativeItemId: 'n-2', disputeId: 'd-2', disputeRound: 2 }] }));
    expect(plan.charges).toHaveLength(1);
    expect(plan.skipped[0].reason).toBe('already_charged');
  });

  it('does not mutate the caller identity set', () => {
    const input = facts();
    planDetection(input);
    expect(input.existingIdentities.size).toBe(0);
  });

  it('skips when the item is still on the report', () => {
    const plan = planDetection(facts({ proofRows: [{ ...baseline, id: 'new-1' }] }));
    expect(plan.skipped[0].reason).toBe('still_present');
  });

  it('plans needs_review for a possible transfer', () => {
    const plan = planDetection(facts({ proofRows: [{ ...baseline, id: 'new-2', creditorName: 'LVNV', accountNumber: '****8888', dateOpened: new Date('2023-01-01') }] }));
    expect(plan.charges[0].status).toBe('needs_review');
    expect(JSON.parse(plan.charges[0].matchSignals)).toMatchObject({ kind: 'uncertain', reason: 'possible_transfer' });
  });

  it('creates nothing without locked fee terms', () => {
    const plan = planDetection(facts({ prices: null }));
    expect(plan.charges).toEqual([]);
    expect(plan.skipped[0].reason).toBe('fee_terms_not_locked');
  });

  it('creates nothing when the frozen price is not positive', () => {
    const plan = planDetection(facts({ prices: { deletion: { collection: 0, other: 0 } } }));
    expect(plan.charges).toEqual([]);
    expect(plan.skipped[0].reason).toBe('fee_terms_not_locked');
  });

  it('plans needs_review when the baseline has no tradeline identity', () => {
    const plan = planDetection(facts({ candidates: [{ ...facts().candidates[0], baseline: { ...baseline, dateOpened: null } }] }));
    expect(plan.charges[0]).toMatchObject({ status: 'needs_review', tradelineIdentity: 'experian|item:n-1' });
  });
});

describe('isNegativeAccountRow', () => {
  const row = (o: Partial<{ accountStatus: string | null; accountType: string | null; paymentStatus: string | null }>) =>
    isNegativeAccountRow({ accountStatus: null, accountType: null, paymentStatus: null, ...o });
  it('flags collections, charge-offs and late statuses only', () => {
    expect(row({ accountStatus: 'collection' })).toBe(true);
    expect(row({ accountStatus: 'charge_off' })).toBe(true);
    expect(row({ accountType: 'collection' })).toBe(true);
    expect(row({ paymentStatus: '30_days_late' })).toBe(true);
    expect(row({ paymentStatus: 'current', accountStatus: 'open' })).toBe(false);
    expect(row({})).toBe(false);
  });
});
