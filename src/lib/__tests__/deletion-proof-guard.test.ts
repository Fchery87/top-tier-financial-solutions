import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn(), update: vi.fn(), transaction: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));

const now = new Date('2024-03-01');
const plan = () => ({
  charges: [{
    negativeItemId: 'n1', disputeId: 'd1', disputeRound: 1, bureau: 'experian' as const, itemType: 'collection' as const, baselineReportId: 'r0',
    baselineReportDate: new Date('2024-01-01'), disputeSentAt: new Date('2024-01-15'),
    baseline: { id: 'a', bureau: 'experian', creditorName: 'MIDLAND', originalCreditor: null, accountNumber: '****1234', accountType: 'collection', accountStatus: 'collection', dateOpened: new Date('2021-03-01'), balance: 1, isNegative: true },
    tradelineIdentity: 'experian|digits:1234|2021-03', status: 'detected' as const, amountCents: 15000, matchConfidence: 100, matchSignals: '{}',
  }],
  skipped: [],
});

describe('persistDetectionPlan', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
  });

  it('locks the proof report and inserts when it is still approved', async () => {
    const reportChain = queryChain([{ parseStatus: 'completed', parserReviewStatus: 'approved' }]);
    dbMock.select.mockReturnValueOnce(reportChain);
    const insert = queryChain([{ id: 'x' }]);
    dbMock.insert.mockReturnValue(insert);
    const { persistDetectionPlan } = await import('@/lib/deletion-detection');
    const outcome = await persistDetectionPlan({ clientId: 'c1', engagementId: 'e1', proofReportId: 'r2', plan: plan(), now });
    expect(reportChain.for).toHaveBeenCalledWith('update');
    expect(outcome.created).toBe(1);
    expect(insert.values.mock.calls.map((call) => call[0].action ?? 'charge')).toEqual(['charge', 'deletion_charge_detected']);
  });

  it('inserts nothing and reports every charge skipped when approval was withdrawn', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ parseStatus: 'completed', parserReviewStatus: 'rejected' }]));
    const { persistDetectionPlan } = await import('@/lib/deletion-detection');
    const outcome = await persistDetectionPlan({ clientId: 'c1', engagementId: 'e1', proofReportId: 'r2', plan: plan(), now });
    expect(dbMock.insert).not.toHaveBeenCalled();
    expect(outcome.created).toBe(0);
    expect(outcome.plan.charges).toEqual([]);
    expect(outcome.plan.skipped).toEqual([{ negativeItemId: 'n1', bureau: 'experian', reason: 'proof_report_not_approved' }]);
  });
});

describe('proof report approval guard', () => {
  beforeEach(() => vi.resetAllMocks());

  it('pure rule: only a completed, approved parse allows confirmation', async () => {
    const { proofReportAllowsConfirmation } = await import('@/lib/deletion-detection');
    expect(proofReportAllowsConfirmation({ parseStatus: 'completed', parserReviewStatus: 'approved' })).toBe(true);
    expect(proofReportAllowsConfirmation({ parseStatus: 'completed', parserReviewStatus: 'rejected' })).toBe(false);
    expect(proofReportAllowsConfirmation({ parseStatus: 'failed', parserReviewStatus: 'approved' })).toBe(false);
    expect(proofReportAllowsConfirmation(null)).toBe(false);
  });

  it('assertProofReportApproved refuses a charge whose proof report was rejected', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ proofKind: 'report_absence', proofReportId: 'r2' }]))
      .mockReturnValueOnce(queryChain([{ parseStatus: 'completed', parserReviewStatus: 'rejected' }]));
    const { assertProofReportApproved } = await import('@/lib/deletion-detection');
    await expect(assertProofReportApproved(dbMock as never, 'dc1')).resolves.toEqual({ ok: false, reason: 'proof_report_not_approved' });
  });

  it('assertProofReportApproved accepts an approved report and a letter-proven charge', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ proofKind: 'report_absence', proofReportId: 'r2' }]))
      .mockReturnValueOnce(queryChain([{ parseStatus: 'completed', parserReviewStatus: 'approved' }]))
      .mockReturnValueOnce(queryChain([{ proofKind: 'bureau_letter', proofReportId: null }]));
    const { assertProofReportApproved } = await import('@/lib/deletion-detection');
    await expect(assertProofReportApproved(dbMock as never, 'dc1')).resolves.toEqual({ ok: true });
    await expect(assertProofReportApproved(dbMock as never, 'dc2')).resolves.toEqual({ ok: true });
  });

  it('assertProofReportApproved refuses a missing charge or a missing proof report', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([])).mockReturnValueOnce(queryChain([{ proofKind: 'report_absence', proofReportId: null }]));
    const { assertProofReportApproved } = await import('@/lib/deletion-detection');
    await expect(assertProofReportApproved(dbMock as never, 'nope')).resolves.toEqual({ ok: false, reason: 'charge_not_found' });
    await expect(assertProofReportApproved(dbMock as never, 'dc3')).resolves.toEqual({ ok: false, reason: 'proof_report_not_approved' });
  });
});
