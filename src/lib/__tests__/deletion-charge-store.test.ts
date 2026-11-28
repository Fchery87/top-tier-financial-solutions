import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn(), update: vi.fn(), transaction: vi.fn() }));
const detectionMock = vi.hoisted(() => ({
  assertProofReportApproved: vi.fn(), loadDetectionCandidate: vi.fn(), loadNewestCoveringReport: vi.fn(),
}));
const uploadMock = vi.hoisted(() => vi.fn());
const pricesMock = vi.hoisted(() => vi.fn());
const belongsMock = vi.hoisted(() => vi.fn());
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/deletion-detection', () => detectionMock);
vi.mock('@/lib/r2-storage', () => ({ uploadToR2: uploadMock }));
vi.mock('@/lib/client-fee-terms-store', () => ({ loadLockedPrices: pricesMock, engagementBelongsToClient: belongsMock }));

import { decideReview } from '@/lib/deletion-charge-store';

const now = new Date('2024-03-01');

describe('decideReview', () => {
  it('verifies a detected charge', () => {
    expect(decideReview({ status: 'detected', action: 'verify', reason: null, acknowledgedFlag: false })).toEqual({ ok: true, next: 'verified' });
  });
  it('requires acknowledging the flag on a needs_review charge', () => {
    expect(decideReview({ status: 'needs_review', action: 'verify', reason: null, acknowledgedFlag: false })).toMatchObject({ ok: false, code: 'ACKNOWLEDGEMENT_REQUIRED' });
    expect(decideReview({ status: 'needs_review', action: 'verify', reason: null, acknowledgedFlag: true })).toEqual({ ok: true, next: 'verified' });
  });
  it('requires a reason to reject', () => {
    expect(decideReview({ status: 'detected', action: 'reject', reason: '  ', acknowledgedFlag: false })).toMatchObject({ ok: false, code: 'REASON_REQUIRED' });
    expect(decideReview({ status: 'detected', action: 'reject', reason: 'Creditor renamed', acknowledgedFlag: false })).toEqual({ ok: true, next: 'rejected' });
  });
  it('refuses to review an invoiced charge', () => {
    expect(decideReview({ status: 'invoiced', action: 'verify', reason: null, acknowledgedFlag: false })).toMatchObject({ ok: false, code: 'INVALID_TRANSITION' });
  });
});

const charge = (o: object = {}) => ({
  id: 'dc1', clientId: 'c1', serviceEngagementId: 'e1', disputeRound: 1, status: 'detected', proofKind: 'report_absence',
  proofReportId: 'r1', matchSignals: null, ...o,
});
const input = (o: object = {}) => ({
  chargeId: 'dc1', clientId: 'c1', action: 'verify' as const, reason: null, acknowledgedFlag: false, actorUserId: 'u1', ipAddress: '1.2.3.4', now, ...o,
});

describe('reviewCharge', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
    detectionMock.assertProofReportApproved.mockResolvedValue({ ok: true });
  });

  function arrange(row: object, update: unknown[] = [{ id: 'dc1' }], locksReport = true) {
    const reportLock = queryChain([{ id: 'r1' }]);
    const chargeLock = queryChain([row]);
    dbMock.select.mockReturnValueOnce(queryChain([row]));
    if (locksReport) dbMock.select.mockReturnValueOnce(reportLock);
    dbMock.select.mockReturnValueOnce(chargeLock).mockReturnValue(queryChain([]));
    const upd = queryChain(update);
    const ins = queryChain(undefined);
    dbMock.update.mockReturnValue(upd);
    dbMock.insert.mockReturnValue(ins);
    return { reportLock, chargeLock, upd, ins };
  }

  it('verifies, locks the report then the charge, and audits with actor and ip', async () => {
    const { reportLock, chargeLock, upd, ins } = arrange(charge());
    const { reviewCharge } = await import('@/lib/deletion-charge-store');
    await expect(reviewCharge(input())).resolves.toMatchObject({ result: 'updated', status: 'verified' });
    expect(reportLock.for).toHaveBeenCalledWith('update');
    expect(chargeLock.for).toHaveBeenCalledWith('update');
    expect(dbMock.select.mock.invocationCallOrder[1]).toBeLessThan(dbMock.select.mock.invocationCallOrder[2]);
    expect(detectionMock.assertProofReportApproved).toHaveBeenCalledWith(dbMock, 'dc1');
    expect(upd.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'verified', verifiedById: 'u1', verifiedAt: now }));
    const audit = ins.values.mock.calls[0][0];
    expect(audit).toMatchObject({ clientId: 'c1', action: 'deletion_charge_verified', performedById: 'u1', ipAddress: '1.2.3.4' });
  });

  it('refuses with 409 when the proof report is no longer approved', async () => {
    arrange(charge());
    detectionMock.assertProofReportApproved.mockResolvedValue({ ok: false, reason: 'proof_report_not_approved' });
    const { reviewCharge } = await import('@/lib/deletion-charge-store');
    await expect(reviewCharge(input())).resolves.toMatchObject({ result: 'rejected', status: 409, code: 'PROOF_REPORT_NOT_APPROVED' });
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('requires acknowledgement when the proof report was rejected', async () => {
    arrange(charge({ status: 'needs_review', matchSignals: JSON.stringify({ proofReportRejected: true }) }));
    const { reviewCharge } = await import('@/lib/deletion-charge-store');
    await expect(reviewCharge(input())).resolves.toMatchObject({ result: 'rejected', status: 400, code: 'ACKNOWLEDGEMENT_REQUIRED' });
    expect(dbMock.update).not.toHaveBeenCalled();
  });

  it('requires acknowledgement for a rejected-proof flag even on a detected charge', async () => {
    arrange(charge({ matchSignals: JSON.stringify({ proofReportRejected: true }) }));
    const { reviewCharge } = await import('@/lib/deletion-charge-store');
    await expect(reviewCharge(input())).resolves.toMatchObject({ result: 'rejected', code: 'ACKNOWLEDGEMENT_REQUIRED' });
  });

  it('returns 409 when the conditional update changes no row', async () => {
    arrange(charge(), []);
    const { reviewCharge } = await import('@/lib/deletion-charge-store');
    await expect(reviewCharge(input())).resolves.toMatchObject({ result: 'rejected', status: 409, code: 'STATUS_CHANGED' });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('returns 404 for another client or an unknown charge', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([charge({ clientId: 'other' })]));
    const { reviewCharge } = await import('@/lib/deletion-charge-store');
    await expect(reviewCharge(input())).resolves.toMatchObject({ result: 'rejected', status: 404 });
    dbMock.select.mockReturnValueOnce(queryChain([]));
    await expect(reviewCharge(input())).resolves.toMatchObject({ result: 'rejected', status: 404 });
  });

  it('maps an invoiced charge to 409 and a missing reason to 400', async () => {
    arrange(charge({ status: 'invoiced' }));
    const { reviewCharge } = await import('@/lib/deletion-charge-store');
    await expect(reviewCharge(input())).resolves.toMatchObject({ status: 409, code: 'INVALID_TRANSITION' });
    arrange(charge(), [{ id: 'dc1' }], false);
    await expect(reviewCharge(input({ action: 'reject', reason: ' ' }))).resolves.toMatchObject({ status: 400, code: 'REASON_REQUIRED' });
  });

  it('rejects with a reason and does not need the proof report check', async () => {
    const { upd, ins } = arrange(charge(), [{ id: 'dc1' }], false);
    const { reviewCharge } = await import('@/lib/deletion-charge-store');
    await expect(reviewCharge(input({ action: 'reject', reason: ' Creditor renamed ' }))).resolves.toMatchObject({ result: 'updated', status: 'rejected' });
    expect(detectionMock.assertProofReportApproved).not.toHaveBeenCalled();
    expect(upd.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'rejected', rejectedById: 'u1', rejectionReason: 'Creditor renamed' }));
    expect(ins.values.mock.calls[0][0]).toMatchObject({ action: 'deletion_charge_rejected', ipAddress: '1.2.3.4' });
  });
});

describe('recordLetterProof', () => {
  const file = { buffer: Buffer.from('x'), name: 'letter.pdf', type: 'application/pdf' };
  const candidate = (o: object = {}) => ({
    negativeItemId: 'n1', disputeId: 'd1', disputeRound: 1, bureau: 'experian', itemType: 'collection', baselineReportId: 'b1',
    baseline: { id: 'a1', bureau: 'experian', creditorName: 'Midland', originalCreditor: null, accountNumber: 'XXXX1234', accountType: 'collection', accountStatus: 'collection', dateOpened: new Date('2022-05-10'), balance: 500, isNegative: true },
    baselineReportDate: new Date('2024-01-01'), disputeSentAt: new Date('2024-01-05'), ...o,
  });
  const base = (o: object = {}) => ({ clientId: 'c1', engagementId: 'e1', file, items: [{ disputeId: 'd1' }], actorUserId: 'u1', ipAddress: null, now, ...o });

  beforeEach(() => {
    vi.resetAllMocks();
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
    pricesMock.mockResolvedValue({ deletion: { other: 1000, collection: 5000 } });
    uploadMock.mockResolvedValue({ key: 'deletion-proof/c1/1-letter.pdf', url: 'u', size: 1 });
    belongsMock.mockResolvedValue(true);
    detectionMock.loadDetectionCandidate.mockResolvedValue(candidate());
    detectionMock.loadNewestCoveringReport.mockResolvedValue(null);
  });

  it('rejects an unsupported type or oversized file before any upload', async () => {
    const { recordLetterProof } = await import('@/lib/deletion-charge-store');
    await expect(recordLetterProof(base({ file: { ...file, type: 'image/gif' } }))).resolves.toMatchObject({ result: 'rejected', status: 400 });
    await expect(recordLetterProof(base({ file: { ...file, buffer: Buffer.alloc(10 * 1024 * 1024 + 1) } }))).resolves.toMatchObject({ result: 'rejected', status: 400 });
    expect(uploadMock).not.toHaveBeenCalled();
  });

  it('rejects an item that is not in the client engagement', async () => {
    detectionMock.loadDetectionCandidate.mockResolvedValue(null);
    const { recordLetterProof } = await import('@/lib/deletion-charge-store');
    await expect(recordLetterProof(base())).resolves.toMatchObject({ result: 'rejected', status: 404, code: 'DISPUTE_NOT_FOUND' });
    expect(uploadMock).not.toHaveBeenCalled();
  });

  it('rejects an engagement that is not the client\'s', async () => {
    belongsMock.mockResolvedValue(false);
    const { recordLetterProof } = await import('@/lib/deletion-charge-store');
    await expect(recordLetterProof(base())).resolves.toMatchObject({ status: 404, code: 'ENGAGEMENT_NOT_FOUND' });
    expect(uploadMock).not.toHaveBeenCalled();
  });

  it('rejects when fee terms are not locked', async () => {
    pricesMock.mockResolvedValue(null);
    const { recordLetterProof } = await import('@/lib/deletion-charge-store');
    await expect(recordLetterProof(base())).resolves.toMatchObject({ status: 409, code: 'FEE_TERMS_NOT_LOCKED' });
    expect(uploadMock).not.toHaveBeenCalled();
  });

  it('creates a detected charge when no newer report contradicts the letter', async () => {
    const ins = queryChain([{ id: 'x' }]);
    dbMock.insert.mockReturnValue(ins);
    const { recordLetterProof } = await import('@/lib/deletion-charge-store');
    await expect(recordLetterProof(base())).resolves.toEqual({ result: 'created', created: 1, needsReview: 0 });
    expect(uploadMock).toHaveBeenCalledWith(file.buffer, 'letter.pdf', 'application/pdf', 'deletion-proof/c1');
    const values = ins.values.mock.calls.map((call) => call[0]).find((v) => v.proofKind === 'bureau_letter');
    expect(values).toMatchObject({ status: 'detected', amountCents: 5000, bureau: 'experian', proofDocumentName: 'letter.pdf', proofReportId: null, baselineReportId: 'b1' });
    expect(ins.onConflictDoNothing).toHaveBeenCalled();
  });

  it('flags needs_review when the newest approved report still shows the item', async () => {
    const c = candidate();
    detectionMock.loadNewestCoveringReport.mockResolvedValue({ id: 'r9', reportDate: new Date('2024-02-01'), rows: [{ ...c.baseline, id: 'z' }] });
    const ins = queryChain([{ id: 'x' }]);
    dbMock.insert.mockReturnValue(ins);
    const { recordLetterProof } = await import('@/lib/deletion-charge-store');
    await expect(recordLetterProof(base())).resolves.toEqual({ result: 'created', created: 1, needsReview: 1 });
    const values = ins.values.mock.calls.map((call) => call[0]).find((v) => v.proofKind === 'bureau_letter');
    expect(values.status).toBe('needs_review');
    expect(JSON.parse(values.matchSignals)).toMatchObject({ reason: 'letter_contradicted_by_report', reviewReason: 'letter_contradicted_by_report', contradictingReportId: 'r9' });
  });

  it('ignores a covering report that is not newer than the baseline', async () => {
    const c = candidate();
    detectionMock.loadNewestCoveringReport.mockResolvedValue({ id: 'b1', reportDate: new Date('2024-01-01'), rows: [c.baseline] });
    const ins = queryChain([{ id: 'x' }]);
    dbMock.insert.mockReturnValue(ins);
    const { recordLetterProof } = await import('@/lib/deletion-charge-store');
    await expect(recordLetterProof(base())).resolves.toMatchObject({ created: 1, needsReview: 0 });
  });
});
