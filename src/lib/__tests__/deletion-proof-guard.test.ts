import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn(), update: vi.fn(), transaction: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));

const now = new Date('2024-03-01');
const plan = () => ({
  charges: [{
    negativeItemId: 'n1', disputeId: 'd1', disputeRound: 1, bureau: 'experian' as const, itemType: 'collection' as const, baselineReportId: 'r0',
    baselineReportDate: new Date('2024-01-01'), disputeSentAt: new Date('2024-01-15'), disputeResponseReceivedAt: null,
    baseline: { id: 'a', bureau: 'experian', creditorName: 'MIDLAND', originalCreditor: null, accountNumber: '****1234', accountType: 'collection', accountStatus: 'collection', dateOpened: new Date('2021-03-01'), balance: 1, isNegative: true },
    tradelineIdentity: 'experian|digits:1234|2021-03', status: 'detected' as const, amountCents: 15000, matchConfidence: 100, matchSignals: '{}',
  }],
  skipped: [],
});

describe('persistDetectionPlan', () => {
  it('drops billing plans calculated by a replaced worker even if the new report is approved', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ parseStatus: 'completed', parserReviewStatus: 'approved', parseStartedAt: new Date(now.getTime() + 1) }]))
      .mockReturnValueOnce(queryChain([{ closureReason: null }]));
    dbMock.insert.mockReturnValue(queryChain([{ id: 'x' }]));
    const { persistDetectionPlan } = await import('@/lib/deletion-detection');
    const result = await persistDetectionPlan({ clientId: 'c1', engagementId: 'e1', proofReportId: 'r2', plan: plan(), now, claimedAt: now });
    expect(result.created).toBe(0);
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    vi.resetAllMocks();
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
  });

  it('locks the proof report and inserts when it is still approved', async () => {
    const reportChain = queryChain([{ parseStatus: 'completed', parserReviewStatus: 'approved' }]);
    const engagementChain = queryChain([{ closureReason: null }]);
    dbMock.select.mockReturnValueOnce(reportChain).mockReturnValueOnce(engagementChain);
    const insert = queryChain([{ id: 'x' }]);
    dbMock.insert.mockReturnValue(insert);
    const { persistDetectionPlan } = await import('@/lib/deletion-detection');
    const outcome = await persistDetectionPlan({ clientId: 'c1', engagementId: 'e1', proofReportId: 'r2', plan: plan(), now });
    expect(reportChain.for).toHaveBeenCalledWith('update');
    // Shared lock, as billing takes it: a client cancellation (FOR NO KEY UPDATE) waits for this write.
    expect(engagementChain.for).toHaveBeenCalledWith('share');
    expect(outcome.created).toBe(1);
    expect(insert.values.mock.calls.map((call) => call[0].action ?? 'charge')).toEqual(['charge', 'deletion_charge_detected']);
    const { decrypt } = await import('@/lib/encryption');
    const stored = insert.values.mock.calls[0][0].creditorName;
    expect(stored).not.toBe('MIDLAND');
    expect(decrypt(stored)).toBe('MIDLAND');
  });

  it('stores a masked account number even when the parsed value was a raw number', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ parseStatus: 'completed', parserReviewStatus: 'approved' }])).mockReturnValueOnce(queryChain([{ closureReason: null }]));
    const insert = queryChain([{ id: 'x' }]);
    dbMock.insert.mockReturnValue(insert);
    const input = plan();
    input.charges[0].baseline = { ...input.charges[0].baseline, accountNumber: '1234567890' };
    const { persistDetectionPlan } = await import('@/lib/deletion-detection');
    await persistDetectionPlan({ clientId: 'c1', engagementId: 'e1', proofReportId: 'r2', plan: input, now });
    expect(insert.values.mock.calls[0][0].accountNumberMasked).toBe('****7890');
  });

  it('inserts nothing and reports every charge skipped when the engagement was closed by a cancellation in the meantime', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ parseStatus: 'completed', parserReviewStatus: 'approved' }]))
      .mockReturnValueOnce(queryChain([{ closureReason: 'cancelled_by_client' }]));
    const { persistDetectionPlan } = await import('@/lib/deletion-detection');
    const outcome = await persistDetectionPlan({ clientId: 'c1', engagementId: 'e1', proofReportId: 'r2', plan: plan(), now });
    expect(dbMock.insert).not.toHaveBeenCalled();
    expect(outcome.created).toBe(0);
    expect(outcome.plan.charges).toEqual([]);
    expect(outcome.plan.skipped).toEqual([{ negativeItemId: 'n1', bureau: 'experian', reason: 'engagement_cancelled' }]);
  });

  it('still writes charges for an engagement closed for another reason (staff-run detection on finished work)', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ parseStatus: 'completed', parserReviewStatus: 'approved' }]))
      .mockReturnValueOnce(queryChain([{ closureReason: 'completed' }]));
    dbMock.insert.mockReturnValue(queryChain([{ id: 'x' }]));
    const { persistDetectionPlan } = await import('@/lib/deletion-detection');
    const outcome = await persistDetectionPlan({ clientId: 'c1', engagementId: 'e1', proofReportId: 'r2', plan: plan(), now });
    expect(outcome.created).toBe(1);
  });

  it('treats a missing engagement row like a closed one', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ parseStatus: 'completed', parserReviewStatus: 'approved' }]))
      .mockReturnValueOnce(queryChain([]));
    const { persistDetectionPlan } = await import('@/lib/deletion-detection');
    const outcome = await persistDetectionPlan({ clientId: 'c1', engagementId: 'e1', proofReportId: 'r2', plan: plan(), now });
    expect(outcome.created).toBe(0);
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
      .mockReturnValueOnce(queryChain([{ proofKind: 'bureau_letter', proofReportId: null, proofDocumentUrl: 'deletion-proof/c1/letter.pdf' }]));
    const { assertProofReportApproved } = await import('@/lib/deletion-detection');
    await expect(assertProofReportApproved(dbMock as never, 'dc1')).resolves.toEqual({ ok: true });
    await expect(assertProofReportApproved(dbMock as never, 'dc2')).resolves.toEqual({ ok: true });
  });

  it('assertProofReportApproved refuses a bureau-letter charge that has no document (backfill without a report)', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ proofKind: 'bureau_letter', proofReportId: null, proofDocumentUrl: null }]));
    const { assertProofReportApproved } = await import('@/lib/deletion-detection');
    await expect(assertProofReportApproved(dbMock as never, 'dc9')).resolves.toEqual({ ok: false, reason: 'proof_required' });
  });

  it('assertProofReportApproved refuses a missing charge or a missing proof report', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([])).mockReturnValueOnce(queryChain([{ proofKind: 'report_absence', proofReportId: null }]));
    const { assertProofReportApproved } = await import('@/lib/deletion-detection');
    await expect(assertProofReportApproved(dbMock as never, 'nope')).resolves.toEqual({ ok: false, reason: 'charge_not_found' });
    await expect(assertProofReportApproved(dbMock as never, 'dc3')).resolves.toEqual({ ok: false, reason: 'proof_report_not_approved' });
  });
});

describe('persistBackfillCharges', () => {
  const withReport = () => ({ ...plan().charges[0], status: 'needs_review' as const, proofReportId: 'r2' });
  const noReport = () => ({ ...plan().charges[0], disputeId: 'd2', negativeItemId: 'n2', tradelineIdentity: 'experian|n2', status: 'needs_review' as const, proofReportId: null });
  const args = (charges: unknown[]) => ({ clientId: 'c1', engagementId: 'e1', charges: charges as never, actorUserId: 'u1', ipAddress: '9.9.9.9', now });

  beforeEach(() => {
    vi.resetAllMocks();
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
  });

  it('locks each proof report, creates needs_review charges and audits with actor and ip', async () => {
    const reportChain = queryChain([{ parseStatus: 'completed', parserReviewStatus: 'approved' }]);
    const engagementChain = queryChain([{ closureReason: null }]);
    dbMock.select.mockReturnValueOnce(reportChain).mockReturnValueOnce(engagementChain);
    const insert = queryChain([{ id: 'x' }]);
    dbMock.insert.mockReturnValue(insert);
    const { persistBackfillCharges } = await import('@/lib/deletion-detection');
    const outcome = await persistBackfillCharges(args([withReport(), noReport()]));
    expect(reportChain.for).toHaveBeenCalledWith('update');
    expect(dbMock.select).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({ created: 2, skipped: [] });
    const writes = insert.values.mock.calls.map((call) => call[0]);
    expect(writes[0].creditorName).not.toBe('MIDLAND');
    expect(writes[0]).toMatchObject({ status: 'needs_review', proofKind: 'report_absence', proofReportId: 'r2' });
    expect(writes[1]).toMatchObject({ action: 'deletion_charge_detected', performedById: 'u1', ipAddress: '9.9.9.9' });
    expect(writes[2]).toMatchObject({ status: 'needs_review', proofKind: 'bureau_letter', proofReportId: null, matchConfidence: null });
    expect(writes[3]).toMatchObject({ performedById: 'u1', ipAddress: '9.9.9.9' });
  });

  it('skips charges whose proof report lost approval but still writes the report-less ones', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ parseStatus: 'completed', parserReviewStatus: 'rejected' }]));
    const insert = queryChain([{ id: 'x' }]);
    dbMock.insert.mockReturnValue(insert);
    const { persistBackfillCharges } = await import('@/lib/deletion-detection');
    const outcome = await persistBackfillCharges(args([withReport(), noReport()]));
    expect(outcome).toEqual({ created: 1, skipped: [{ disputeId: 'd1', reason: 'proof_report_not_approved' }] });
  });

  it('reports a conflicting live charge as already_charged and writes no audit row for it', async () => {
    dbMock.insert.mockReturnValue(queryChain([]));
    const { persistBackfillCharges } = await import('@/lib/deletion-detection');
    const outcome = await persistBackfillCharges(args([noReport()]));
    expect(outcome).toEqual({ created: 0, skipped: [{ disputeId: 'd2', reason: 'already_charged' }] });
    expect(dbMock.insert).toHaveBeenCalledTimes(1);
  });
});
