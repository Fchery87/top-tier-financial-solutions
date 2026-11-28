import { describe, expect, it } from 'vitest';
import { FeeTermsError } from '@/lib/fee-terms';
import { legacyFlatPrices, selectLegacyTermsCandidates, type LegacyTermsRow } from '@/lib/legacy-fee-terms';

const signed = new Date('2026-01-05T12:00:00Z');
const base: LegacyTermsRow = {
  engagementId: 'e1',
  clientId: 'c1',
  serviceType: 'credit_restoration',
  feeModel: 'pay_per_delete',
  amountCents: 5000,
  hasTerms: false,
  agreements: [{ id: 'a1', status: 'signed', signedAt: signed, cancelledAt: null }],
};

describe('legacyFlatPrices', () => {
  it('builds a flat price', () => {
    expect(legacyFlatPrices(5000)).toEqual({ deletion: { other: 5000 } });
  });
  it.each([0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])('rejects %s', (value) => {
    expect(() => legacyFlatPrices(value)).toThrow(FeeTermsError);
  });
});

describe('selectLegacyTermsCandidates', () => {
  it('selects a signed pay-per-delete restoration engagement without terms', () => {
    const { candidates, skipped } = selectLegacyTermsCandidates([base]);
    expect(skipped).toEqual([]);
    expect(candidates).toEqual([
      { engagementId: 'e1', clientId: 'c1', agreementId: 'a1', lockedAt: signed, prices: { deletion: { other: 5000 } } },
    ]);
  });

  it('uses the latest signed agreement and ignores cancelled or unsigned ones', () => {
    const later = new Date('2026-02-01T00:00:00Z');
    const { candidates } = selectLegacyTermsCandidates([{
      ...base,
      agreements: [
        { id: 'a1', status: 'signed', signedAt: signed, cancelledAt: null },
        { id: 'a2', status: 'signed', signedAt: later, cancelledAt: null },
        { id: 'a3', status: 'signed', signedAt: new Date('2026-03-01T00:00:00Z'), cancelledAt: new Date('2026-03-02T00:00:00Z') },
        { id: 'a4', status: 'pending', signedAt: null, cancelledAt: null },
      ],
    }]);
    expect(candidates.map((c) => c.agreementId)).toEqual(['a2']);
  });

  it('skips other engagements, fee models, existing terms and unsigned clients', () => {
    const { candidates, skipped } = selectLegacyTermsCandidates([
      { ...base, engagementId: 'audit', serviceType: 'credit_audit' },
      { ...base, engagementId: 'flat', feeModel: 'flat_fee' },
      { ...base, engagementId: 'has', hasTerms: true },
      { ...base, engagementId: 'unsigned', agreements: [{ id: 'a', status: 'pending', signedAt: null, cancelledAt: null }] },
    ]);
    expect(candidates).toEqual([]);
    expect(skipped).toEqual([]);
  });

  it('reports an invalid fee amount instead of throwing', () => {
    const { candidates, skipped } = selectLegacyTermsCandidates([{ ...base, amountCents: 0 }]);
    expect(candidates).toEqual([]);
    expect(skipped).toEqual([{ engagementId: 'e1', reason: expect.stringContaining('positive') }]);
  });
});
