import { describe, expect, it } from 'vitest';
import { FeeTermsError } from '@/lib/fee-terms';
import { decideBackfillApply, legacyFlatPrices, selectLegacyTermsCandidates, type LegacyTermsRow } from '@/lib/legacy-fee-terms';

const signed = new Date('2026-01-05T12:00:00Z');
const base: LegacyTermsRow = {
  engagementId: 'e1',
  clientId: 'c1',
  serviceType: 'credit_restoration',
  feeModel: 'pay_per_delete',
  amountCents: 5000,
  hasTerms: false,
  linkedAgreementIds: [],
  agreements: [{ id: 'a1', status: 'signed', signedAt: signed, cancelledAt: null, feeTermsSnapshot: null }],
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
        { id: 'a1', status: 'signed', signedAt: signed, cancelledAt: null, feeTermsSnapshot: null },
        { id: 'a2', status: 'signed', signedAt: later, cancelledAt: null, feeTermsSnapshot: null },
        { id: 'a3', status: 'signed', signedAt: new Date('2026-03-01T00:00:00Z'), cancelledAt: new Date('2026-03-02T00:00:00Z'), feeTermsSnapshot: null },
        { id: 'a4', status: 'pending', signedAt: null, cancelledAt: null, feeTermsSnapshot: null },
      ],
    }]);
    expect(candidates.map((c) => c.agreementId)).toEqual(['a2']);
  });

  it('skips other engagements, fee models, existing terms and unsigned clients', () => {
    const { candidates, skipped } = selectLegacyTermsCandidates([
      { ...base, engagementId: 'audit', serviceType: 'credit_audit' },
      { ...base, engagementId: 'flat', feeModel: 'flat_fee' },
      { ...base, engagementId: 'has', hasTerms: true },
      { ...base, engagementId: 'unsigned', agreements: [{ id: 'a', status: 'pending', signedAt: null, cancelledAt: null, feeTermsSnapshot: null }] },
    ]);
    expect(candidates).toEqual([]);
    expect(skipped).toEqual([]);
  });

  it('reports an invalid fee amount instead of throwing', () => {
    const { candidates, skipped } = selectLegacyTermsCandidates([{ ...base, amountCents: 0 }]);
    expect(candidates).toEqual([]);
    expect(skipped).toEqual([{ engagementId: 'e1', reason: expect.stringContaining('positive') }]);
  });

  it('skips when the agreement snapshot shows a different flat fee than the fee plan', () => {
    const snapshot = 'Service package: X\nFee model: Pay per deleted item\nFee: $75.00 per deleted item';
    const { candidates, skipped } = selectLegacyTermsCandidates([
      { ...base, agreements: [{ id: 'a1', status: 'signed', signedAt: signed, cancelledAt: null, feeTermsSnapshot: snapshot }] },
    ]);
    expect(candidates).toEqual([]);
    expect(skipped).toEqual([{ engagementId: 'e1', reason: expect.stringContaining('does not match') }]);
  });

  it('accepts a snapshot whose flat fee matches the fee plan', () => {
    const snapshot = 'Service package: X\nFee model: Pay per deleted item\nFee: $50.00 per deleted item';
    const { candidates } = selectLegacyTermsCandidates([
      { ...base, agreements: [{ id: 'a1', status: 'signed', signedAt: signed, cancelledAt: null, feeTermsSnapshot: snapshot }] },
    ]);
    expect(candidates).toHaveLength(1);
  });

  it('skips every engagement that would share one agreement', () => {
    const { candidates, skipped } = selectLegacyTermsCandidates([base, { ...base, engagementId: 'e2' }]);
    expect(candidates).toEqual([]);
    expect(skipped.map((entry) => entry.engagementId).sort()).toEqual(['e1', 'e2']);
    expect(skipped[0].reason).toContain('ambiguous');
  });

  it('skips an agreement already linked to another terms row', () => {
    const { candidates, skipped } = selectLegacyTermsCandidates([{ ...base, linkedAgreementIds: ['a1'] }]);
    expect(candidates).toEqual([]);
    expect(skipped).toEqual([{ engagementId: 'e1', reason: expect.stringContaining('already linked') }]);
  });
});

describe('decideBackfillApply', () => {
  const local = 'postgres://u:p@localhost:5432/dev';
  const ok = { databaseUrl: local, productionUrl: undefined, allowApplyEnv: '1', confirmFlag: false };

  it('allows a localhost database with the env marker', () => {
    expect(decideBackfillApply(ok)).toEqual({ ok: true });
  });
  it('refuses without the env marker', () => {
    expect(decideBackfillApply({ ...ok, allowApplyEnv: undefined })).toMatchObject({ ok: false });
  });
  it('refuses a remote host unless the explicit flag is also given', () => {
    const remote = { ...ok, databaseUrl: 'postgres://u:p@dev-db.example.com/x' };
    expect(decideBackfillApply(remote)).toMatchObject({ ok: false });
    expect(decideBackfillApply({ ...remote, confirmFlag: true })).toEqual({ ok: true });
  });
  it('refuses when the url equals the production url, even with every marker', () => {
    expect(decideBackfillApply({ ...ok, productionUrl: local, confirmFlag: true })).toMatchObject({ ok: false });
  });
  it('refuses a missing or unparsable database url', () => {
    expect(decideBackfillApply({ ...ok, databaseUrl: undefined })).toMatchObject({ ok: false });
    expect(decideBackfillApply({ ...ok, databaseUrl: 'nonsense', confirmFlag: true })).toMatchObject({ ok: false });
  });
});
