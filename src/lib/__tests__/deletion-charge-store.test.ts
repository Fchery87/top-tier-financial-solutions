import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { creditReports, deletionCharges, serviceEngagements } from '@/db/schema';
import { encryptChargeCreditor } from '@/lib/db-encryption';
import { decrypt, isCiphertextValue } from '@/lib/encryption';
import { maskAccountNumber } from '@/lib/account-mask';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn(), update: vi.fn(), transaction: vi.fn() }));
const detectionMock = vi.hoisted(() => ({
  assertProofReportApproved: vi.fn(), assertPayPerDeleteEngagement: vi.fn(), loadDisputeCandidates: vi.fn(), loadEngagementCandidates: vi.fn(), loadBillingGuards: vi.fn(), baselineUnderReview: vi.fn(), disputeMissingSendDate: vi.fn(), loadNewestCoveringReport: vi.fn(),
}));
const uploadMock = vi.hoisted(() => vi.fn());
const deleteMock = vi.hoisted(() => vi.fn());
const pricesMock = vi.hoisted(() => vi.fn());
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/deletion-detection', () => detectionMock);
vi.mock('@/lib/r2-storage', () => ({ uploadToR2: uploadMock, deleteFromR2: deleteMock }));
vi.mock('@/lib/client-fee-terms-store', () => ({ loadLockedPrices: pricesMock }));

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
  id: 'dc1', clientId: 'c1', serviceEngagementId: 'e1', bureau: 'experian' as const,
  creditorName: 'Midland Credit', accountNumberMasked: '****1234',
  itemType: 'collection' as const, amountCents: 15000,
  disputeRound: 1, status: 'detected', proofKind: 'report_absence',
  proofReportId: 'r1', matchSignals: null, detectedAt: new Date('2024-02-01'), ...o,
});
const input = (o: object = {}) => ({
  chargeId: 'dc1', clientId: 'c1', action: 'verify' as const, reason: null, acknowledgedFlag: false, actorUserId: 'u1', ipAddress: '1.2.3.4', now, ...o,
});

describe('reviewCharge', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
    detectionMock.assertProofReportApproved.mockResolvedValue({ ok: true });
    detectionMock.assertPayPerDeleteEngagement.mockResolvedValue({ ok: true, clientId: 'c1' });
  });

  function arrange(row: object, update: unknown[] = [{ id: 'dc1' }], locksReport = true, others: unknown[] = []) {
    dbMock.select.mockReset();
    const reportLock = queryChain([{ id: 'r1' }]);
    const engagementLock = queryChain([{ id: 'e1' }]);
    const chargeLock = queryChain([row]);
    const othersQuery = queryChain(others);
    dbMock.select.mockReturnValueOnce(queryChain([row]));
    if (locksReport) {
      dbMock.select.mockReturnValueOnce(reportLock);
      dbMock.select.mockReturnValueOnce(engagementLock);
    }
    dbMock.select.mockReturnValueOnce(chargeLock);
    if (locksReport) dbMock.select.mockReturnValueOnce(othersQuery);
    dbMock.select.mockReturnValue(queryChain([]));
    const upd = queryChain(update);
    const ins = queryChain(undefined);
    dbMock.update.mockReturnValue(upd);
    dbMock.insert.mockReturnValue(ins);
    return { reportLock, engagementLock, chargeLock, othersQuery, upd, ins };
  }

  it('verifies, locks the report, client engagements, then the charge, and audits with actor and ip', async () => {
    const { reportLock, engagementLock, chargeLock, upd, ins } = arrange(charge());
    const { reviewCharge } = await import('@/lib/deletion-charge-store');
    await expect(reviewCharge(input())).resolves.toMatchObject({ result: 'updated', status: 'verified' });
    expect(reportLock.for).toHaveBeenCalledWith('update');
    expect(engagementLock.for).toHaveBeenCalledWith('update');
    expect(engagementLock.orderBy).toHaveBeenCalled();
    expect(chargeLock.for).toHaveBeenCalledWith('update');
    expect(dbMock.select.mock.invocationCallOrder[1]).toBeLessThan(dbMock.select.mock.invocationCallOrder[2]);
    expect(dbMock.select.mock.invocationCallOrder[2]).toBeLessThan(dbMock.select.mock.invocationCallOrder[3]);
    expect(detectionMock.assertProofReportApproved).toHaveBeenCalledWith(dbMock, 'dc1');
    expect(upd.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'verified', verifiedById: 'u1', verifiedAt: now }));
    const audit = ins.values.mock.calls[0][0];
    expect(audit).toMatchObject({ clientId: 'c1', action: 'deletion_charge_verified', performedById: 'u1', ipAddress: '1.2.3.4' });
  });

  it('refuses to verify a charge whose match evidence cannot be read, and writes nothing', async () => {
    arrange(charge({ matchSignals: `v3:retired_key:${'c'.repeat(24)}:${'d'.repeat(32)}:${'e'.repeat(32)}` }));
    const { reviewCharge } = await import('@/lib/deletion-charge-store');
    await expect(reviewCharge(input())).resolves.toMatchObject({ result: 'rejected', status: 409, code: 'MATCH_EVIDENCE_UNREADABLE' });
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('refuses to verify when the engagement is not pay-per-delete', async () => {
    arrange(charge());
    detectionMock.assertPayPerDeleteEngagement.mockResolvedValue({ ok: false, reason: 'not_pay_per_delete' });
    const { reviewCharge } = await import('@/lib/deletion-charge-store');
    await expect(reviewCharge(input())).resolves.toMatchObject({ result: 'rejected', status: 409, code: 'NOT_PAY_PER_DELETE' });
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('returns INVALID_TRANSITION for an invoiced charge even when flagged', async () => {
    arrange(charge({ status: 'invoiced', matchSignals: JSON.stringify({ proofReportRejected: true }) }));
    const { reviewCharge } = await import('@/lib/deletion-charge-store');
    await expect(reviewCharge(input())).resolves.toMatchObject({ status: 409, code: 'INVALID_TRANSITION' });
  });

  it('does not wait for a company letter’s answer before drafting the round invoice', async () => {
    arrange(charge());
    const verified = { disputeRound: 1, status: 'verified', invoiceLineItemId: null, reinsertionFlaggedAt: null };
    dbMock.select
      .mockReturnValueOnce(queryChain([verified]))
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce(queryChain([
        { responseReceivedAt: now, escalationPath: 'bureau' },
        { responseReceivedAt: null, escalationPath: 'collector' },
      ]));
    const { reviewCharge } = await import('@/lib/deletion-charge-store');
    await expect(reviewCharge(input())).resolves.toMatchObject({ status: 'verified', roundReady: true });
  });

  it('does not wait for an unanswered CFPB complaint in the same round once all bureau answers are recorded', async () => {
    arrange(charge());
    const verified = { disputeRound: 1, status: 'verified', invoiceLineItemId: null, reinsertionFlaggedAt: null };
    dbMock.select
      .mockReturnValueOnce(queryChain([verified]))
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce(queryChain([
        { responseReceivedAt: now, escalationPath: 'bureau' },
        { responseReceivedAt: null, escalationPath: 'cfpb' },
        { responseReceivedAt: null, escalationPath: null, policyDecision: JSON.stringify({ targetRecipient: 'cfpb' }) },
      ]));
    const { reviewCharge } = await import('@/lib/deletion-charge-store');
    await expect(reviewCharge(input())).resolves.toMatchObject({ status: 'verified', roundReady: true });
    const disputeFields = dbMock.select.mock.calls.map(call => Object.keys(call[0] ?? {})).find(keys => keys.includes('responseReceivedAt'));
    expect(disputeFields).toContain('policyDecision');
  });

  it('still waits for a bureau dispute without an answer', async () => {
    arrange(charge());
    const verified = { disputeRound: 1, status: 'verified', invoiceLineItemId: null, reinsertionFlaggedAt: null };
    dbMock.select
      .mockReturnValueOnce(queryChain([verified]))
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce(queryChain([{ responseReceivedAt: null, escalationPath: 'bureau' }]));
    const { reviewCharge } = await import('@/lib/deletion-charge-store');
    await expect(reviewCharge(input())).resolves.toMatchObject({ roundReady: false });
  });

  it('omits roundReady when rejecting', async () => {
    arrange(charge(), [{ id: 'dc1' }], false);
    const { reviewCharge } = await import('@/lib/deletion-charge-store');
    const result = await reviewCharge(input({ action: 'reject', reason: 'x' }));
    expect(result).toEqual({ result: 'updated', status: 'rejected', engagementId: 'e1', round: 1 });
  });

  it('refuses with 409 PROOF_REQUIRED when the charge has no proof on file', async () => {
    arrange(charge());
    detectionMock.assertProofReportApproved.mockResolvedValue({ ok: false, reason: 'proof_required' });
    const { reviewCharge } = await import('@/lib/deletion-charge-store');
    await expect(reviewCharge(input())).resolves.toMatchObject({ result: 'rejected', status: 409, code: 'PROOF_REQUIRED' });
    expect(dbMock.update).not.toHaveBeenCalled();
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
    expect(upd.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'rejected', rejectedById: 'u1', rejectionReason: expect.any(String) }));
    const setPayload = upd.set.mock.calls[0][0] as { rejectionReason: string };
    expect(isCiphertextValue(setPayload.rejectionReason)).toBe(true);
    expect(setPayload.rejectionReason).not.toContain('Creditor renamed');
    expect(decrypt(setPayload.rejectionReason)).toBe('Creditor renamed');
    expect(ins.values.mock.calls[0][0]).toMatchObject({ action: 'deletion_charge_rejected', ipAddress: '1.2.3.4' });
    expect(JSON.parse(ins.values.mock.calls[0][0].details)).not.toHaveProperty('reason');
  });

  describe('multi-type choice verification', () => {
    const multiSignals = JSON.stringify({
      kind: 'gone',
      reviewReason: 'item_types_disagree',
      typeChoices: [
        { itemType: 'collection', amountCents: 15000 },
        { itemType: 'charge_off', amountCents: 20000 },
      ],
    });
    const multiCharge = (o: object = {}) => charge({
      status: 'needs_review',
      itemType: 'collection',
      amountCents: 15000,
      matchSignals: multiSignals,
      ...o,
    });

    it('refuses 400 ITEM_TYPE_REQUIRED when choices exist and no chosenItemType is given', async () => {
      arrange(multiCharge());
      const { reviewCharge } = await import('@/lib/deletion-charge-store');
      await expect(reviewCharge(input({ acknowledgedFlag: true }))).resolves.toMatchObject({
        result: 'rejected',
        status: 400,
        code: 'ITEM_TYPE_REQUIRED',
        error: 'This account has more than one type. Choose which one sets the price',
      });
      expect(dbMock.update).not.toHaveBeenCalled();
      expect(dbMock.insert).not.toHaveBeenCalled();
    });

    it('refuses 400 ITEM_TYPE_NOT_ALLOWED for a type not on the account', async () => {
      arrange(multiCharge());
      const { reviewCharge } = await import('@/lib/deletion-charge-store');
      await expect(reviewCharge(input({ acknowledgedFlag: true, chosenItemType: 'late_payment' }))).resolves.toMatchObject({
        result: 'rejected',
        status: 400,
        code: 'ITEM_TYPE_NOT_ALLOWED',
        error: 'That type was not on this account at this bureau. Reload and choose again',
      });
      expect(dbMock.update).not.toHaveBeenCalled();
      expect(dbMock.insert).not.toHaveBeenCalled();
    });

    it('refuses 400 ITEM_TYPE_NOT_ALLOWED when chosenItemType is given on a single-type charge', async () => {
      arrange(charge({ status: 'detected', matchSignals: JSON.stringify({ kind: 'gone' }) }));
      const { reviewCharge } = await import('@/lib/deletion-charge-store');
      await expect(reviewCharge(input({ chosenItemType: 'collection' }))).resolves.toMatchObject({
        result: 'rejected',
        status: 400,
        code: 'ITEM_TYPE_NOT_ALLOWED',
        error: 'That type was not on this account at this bureau. Reload and choose again',
      });
      expect(dbMock.update).not.toHaveBeenCalled();
      expect(dbMock.insert).not.toHaveBeenCalled();
    });

    it('updates itemType and amountCents from the stored choice in the same UPDATE, leaves identity untouched, and audits old and new values', async () => {
      const { upd, ins } = arrange(multiCharge());
      const { reviewCharge } = await import('@/lib/deletion-charge-store');
      await expect(reviewCharge(input({ acknowledgedFlag: true, chosenItemType: 'charge_off' }))).resolves.toMatchObject({
        result: 'updated',
        status: 'verified',
      });
      expect(upd.set).toHaveBeenCalledTimes(1);
      const setPayload = upd.set.mock.calls[0][0];
      expect(setPayload).toEqual({
        status: 'verified',
        itemType: 'charge_off',
        amountCents: 20000,
        verifiedById: 'u1',
        verifiedAt: now,
        updatedAt: now,
      });
      expect(setPayload).not.toHaveProperty('negativeItemId');
      expect(setPayload).not.toHaveProperty('tradelineIdentity');
      const audit = ins.values.mock.calls[0][0];
      expect(audit).toMatchObject({ action: 'deletion_charge_verified', performedById: 'u1', ipAddress: '1.2.3.4' });
      expect(JSON.parse(audit.details)).toMatchObject({
        deletion_charge_id: 'dc1',
        chosen_item_type: {
          from_item_type: 'collection',
          to_item_type: 'charge_off',
          from_amount_cents: 15000,
          to_amount_cents: 20000,
        },
      });
    });

    it('audits chosen_item_type even when staff confirm the default type', async () => {
      const { upd, ins } = arrange(multiCharge());
      const { reviewCharge } = await import('@/lib/deletion-charge-store');
      await expect(reviewCharge(input({ acknowledgedFlag: true, chosenItemType: 'collection' }))).resolves.toMatchObject({
        result: 'updated',
        status: 'verified',
      });
      expect(upd.set).toHaveBeenCalledWith(expect.objectContaining({ itemType: 'collection', amountCents: 15000 }));
      expect(JSON.parse(ins.values.mock.calls[0][0].details)).toMatchObject({
        chosen_item_type: {
          from_item_type: 'collection',
          to_item_type: 'collection',
          from_amount_cents: 15000,
          to_amount_cents: 15000,
        },
      });
    });

    it.each([
      ['null', { typeChoices: null }],
      ['not an array', { typeChoices: 'collection' }],
      ['only one choice', { typeChoices: [{ itemType: 'collection', amountCents: 15000 }] }],
      ['duplicate types', { typeChoices: [{ itemType: 'collection', amountCents: 15000 }, { itemType: 'collection', amountCents: 20000 }] }],
      ['unknown type', { typeChoices: [{ itemType: 'collection', amountCents: 15000 }, { itemType: 'bogus', amountCents: 20000 }] }],
      ['non-positive price', { typeChoices: [{ itemType: 'collection', amountCents: 15000 }, { itemType: 'charge_off', amountCents: 0 }] }],
      ['fractional price', { typeChoices: [{ itemType: 'collection', amountCents: 15000 }, { itemType: 'charge_off', amountCents: 199.5 }] }],
    ])('refuses 409 MATCH_EVIDENCE_UNREADABLE when stored typeChoices is malformed (%s)', async (_label, badSignals) => {
      arrange(multiCharge({ matchSignals: JSON.stringify({ kind: 'gone', ...badSignals }) }));
      const { reviewCharge } = await import('@/lib/deletion-charge-store');
      await expect(reviewCharge(input({ acknowledgedFlag: true, chosenItemType: 'collection' }))).resolves.toMatchObject({
        result: 'rejected',
        status: 409,
        code: 'MATCH_EVIDENCE_UNREADABLE',
      });
      expect(dbMock.update).not.toHaveBeenCalled();
      expect(dbMock.insert).not.toHaveBeenCalled();
    });

    it.each([['truncated JSON', '{"kind":"gone","typeChoices":[{"item'], ['an array', '[]'], ['a scalar', '42'], ['JSON null', 'null'], ['an empty value', '']])(
      'refuses to verify when the whole evidence is damaged (%s), so the choice cannot be skipped', async (_label, matchSignals) => {
        arrange(multiCharge({ matchSignals }));
        const { reviewCharge } = await import('@/lib/deletion-charge-store');
        await expect(reviewCharge(input({ acknowledgedFlag: true }))).resolves.toMatchObject({ result: 'rejected', status: 409, code: 'MATCH_EVIDENCE_UNREADABLE' });
        expect(dbMock.update).not.toHaveBeenCalled();
        expect(dbMock.insert).not.toHaveBeenCalled();
      });

    it('cannot change type once a charge is already verified', async () => {
      arrange(multiCharge({ status: 'verified' }));
      const { reviewCharge } = await import('@/lib/deletion-charge-store');
      await expect(reviewCharge(input({ acknowledgedFlag: true, chosenItemType: 'charge_off' }))).resolves.toMatchObject({
        result: 'rejected',
        status: 409,
        code: 'INVALID_TRANSITION',
      });
      expect(dbMock.update).not.toHaveBeenCalled();
    });

    it('still verifies a legacy item_types_disagree charge without stored typeChoices', async () => {
      const { upd, ins } = arrange(charge({ status: 'needs_review', matchSignals: JSON.stringify({ kind: 'gone', reviewReason: 'item_types_disagree' }) }));
      const { reviewCharge } = await import('@/lib/deletion-charge-store');
      await expect(reviewCharge(input({ acknowledgedFlag: true }))).resolves.toMatchObject({ result: 'updated', status: 'verified' });
      expect(upd.set.mock.calls[0][0]).not.toHaveProperty('itemType');
      expect(upd.set.mock.calls[0][0]).not.toHaveProperty('amountCents');
      expect(JSON.parse(ins.values.mock.calls[0][0].details)).not.toHaveProperty('chosen_item_type');
    });

    it('ignores chosenItemType when rejecting', async () => {
      const { upd } = arrange(multiCharge(), [{ id: 'dc1' }], false);
      const { reviewCharge } = await import('@/lib/deletion-charge-store');
      await expect(reviewCharge(input({ action: 'reject', reason: 'Still reporting', chosenItemType: 'late_payment' }))).resolves.toMatchObject({
        result: 'updated',
        status: 'rejected',
      });
      expect(upd.set.mock.calls[0][0]).not.toHaveProperty('itemType');
      expect(upd.set.mock.calls[0][0]).not.toHaveProperty('amountCents');
    });

    it('still enforces acknowledgement, proof and possible-duplicate refusals on a multi-type charge without writing anything', async () => {
      const { reviewCharge } = await import('@/lib/deletion-charge-store');

      arrange(multiCharge());
      await expect(reviewCharge(input({ acknowledgedFlag: false, chosenItemType: 'charge_off' }))).resolves.toMatchObject({ status: 400, code: 'ACKNOWLEDGEMENT_REQUIRED' });
      expect(dbMock.update).not.toHaveBeenCalled();

      arrange(multiCharge());
      detectionMock.assertProofReportApproved.mockResolvedValueOnce({ ok: false, reason: 'proof_required' });
      await expect(reviewCharge(input({ acknowledgedFlag: true, chosenItemType: 'charge_off' }))).resolves.toMatchObject({ status: 409, code: 'PROOF_REQUIRED' });
      expect(dbMock.update).not.toHaveBeenCalled();

      arrange(multiCharge());
      detectionMock.assertProofReportApproved.mockResolvedValueOnce({ ok: false, reason: 'proof_report_not_approved' });
      await expect(reviewCharge(input({ acknowledgedFlag: true, chosenItemType: 'charge_off' }))).resolves.toMatchObject({ status: 409, code: 'PROOF_REPORT_NOT_APPROVED' });
      expect(dbMock.update).not.toHaveBeenCalled();

      arrange(multiCharge({ creditorName: encryptChargeCreditor('MIDLAND CREDIT') }), [{ id: 'dc1' }], true, [{
        id: 'dc-prev', clientId: 'c1', serviceEngagementId: 'e1', bureau: 'experian', status: 'invoiced',
        disputeRound: 1, creditorName: encryptChargeCreditor('Midland Credit Management LLC'), accountNumberMasked: '****1234', detectedAt: new Date('2024-01-15'),
      }]);
      await expect(reviewCharge(input({ acknowledgedFlag: true, chosenItemType: 'charge_off' }))).resolves.toMatchObject({ status: 409, code: 'POSSIBLE_DUPLICATE_CHARGE' });
      expect(dbMock.update).not.toHaveBeenCalled();
    });
  });

  describe('duplicate-charge guard', () => {
    const existingDetectedAt = new Date('2024-01-15T10:00:00.000Z');
    const existing = (o: object = {}) => ({
      id: 'dc-prev',
      clientId: 'c1',
      serviceEngagementId: 'e1',
      bureau: 'experian' as const,
      status: 'invoiced' as const,
      disputeRound: 1,
      creditorName: encryptChargeCreditor('Midland Credit Management LLC'),
      accountNumberMasked: '5555111122221234',
      detectedAt: existingDetectedAt,
      ...o,
    });

    it('refuses with 409 POSSIBLE_DUPLICATE_CHARGE, decrypts creditorName, and masks account numbers', async () => {
      const target = charge({ creditorName: encryptChargeCreditor('MIDLAND CREDIT MGMT'), accountNumberMasked: '****1234' });
      const { othersQuery } = arrange(target, [{ id: 'dc1' }], true, [existing()]);
      const { reviewCharge } = await import('@/lib/deletion-charge-store');
      const result = await reviewCharge(input());
      expect(result).toMatchObject({
        result: 'rejected',
        status: 409,
        code: 'POSSIBLE_DUPLICATE_CHARGE',
        possibleDuplicates: [{
          id: 'dc-prev',
          round: 1,
          status: 'invoiced',
          creditorName: 'Midland Credit Management LLC',
          accountNumberMasked: '****1234',
          detectedAt: existingDetectedAt,
        }],
      });
      expect(JSON.stringify(result)).not.toContain('5555111122221234');
      expect(dbMock.update).not.toHaveBeenCalled();
      expect(dbMock.insert).not.toHaveBeenCalled();

      // Query scopes to the same client across all engagements (no service_engagement_id filter).
      const whereExpr = othersQuery.where.mock.calls[0][0];
      const { sql, params } = new PgDialect().sqlToQuery(whereExpr);
      expect(sql).toContain('"deletion_charges"."client_id" = $');
      expect(sql).not.toContain('service_engagement_id');
      expect(params).toContain('c1');
    });

    it('warns that account numbers could not be compared when either side lacks usable digits', async () => {
      arrange(charge({ accountNumberMasked: null }), [{ id: 'dc1' }], true, [existing({ accountNumberMasked: '****1234' })]);
      const { reviewCharge } = await import('@/lib/deletion-charge-store');
      const result = await reviewCharge(input());
      expect(result).toMatchObject({ result: 'rejected', status: 409, code: 'POSSIBLE_DUPLICATE_CHARGE' });
      if (result.result === 'rejected') {
        expect(result.error).toMatch(/account numbers could not be compared/i);
      }
    });

    it('counts a matching charge from another engagement of the same client', async () => {
      arrange(charge({ serviceEngagementId: 'e2' }), [{ id: 'dc1' }], true, [existing({ serviceEngagementId: 'e1', status: 'waived' })]);
      const { reviewCharge } = await import('@/lib/deletion-charge-store');
      await expect(reviewCharge(input())).resolves.toMatchObject({
        result: 'rejected',
        status: 409,
        code: 'POSSIBLE_DUPLICATE_CHARGE',
        possibleDuplicates: [expect.objectContaining({ id: 'dc-prev', status: 'waived' })],
      });
    });

    it('never counts another client’s charge as a duplicate', async () => {
      arrange(charge(), [{ id: 'dc1' }], true, [existing({ clientId: 'other-client' })]);
      const { reviewCharge } = await import('@/lib/deletion-charge-store');
      await expect(reviewCharge(input())).resolves.toMatchObject({ result: 'updated', status: 'verified' });
    });

    it('verifies once the shown charge is confirmed as another account, and records only ids in audit details, never names or digits', async () => {
      const { ins } = arrange(charge({ creditorName: encryptChargeCreditor('MIDLAND CREDIT') }), [{ id: 'dc1' }], true, [existing()]);
      const { reviewCharge } = await import('@/lib/deletion-charge-store');
      await expect(reviewCharge(input({ confirmedDifferentFrom: ['dc-prev'] }))).resolves.toMatchObject({ result: 'updated', status: 'verified' });
      const audit = ins.values.mock.calls[0][0];
      expect(audit.action).toBe('deletion_charge_verified');
      const details = JSON.parse(audit.details);
      expect(details).toMatchObject({
        deletion_charge_id: 'dc1',
        confirmed_different_account: true,
        possible_duplicate_charge_ids: ['dc-prev'],
      });
      expect(audit.details).not.toMatch(/midland|1234|5555/i);
    });

    it('asks again when a matching charge appeared after the one staff confirmed', async () => {
      arrange(charge(), [{ id: 'dc1' }], true, [existing(), existing({ id: 'dc-later' })]);
      const { reviewCharge } = await import('@/lib/deletion-charge-store');
      await expect(reviewCharge(input({ confirmedDifferentFrom: ['dc-prev'] }))).resolves.toMatchObject({
        code: 'POSSIBLE_DUPLICATE_CHARGE', possibleDuplicates: [{ id: 'dc-prev' }, { id: 'dc-later' }],
      });
      expect(dbMock.update).not.toHaveBeenCalled();
    });

    it('is not blocked by another account whose stored name cannot be decrypted', async () => {
      const damaged = `${encryptChargeCreditor('Damaged').slice(0, -6)}AAAAAA`;
      arrange(charge(), [{ id: 'dc1' }], true, [existing({ creditorName: damaged, accountNumberMasked: 'XXXX9999' })]);
      const { reviewCharge } = await import('@/lib/deletion-charge-store');
      await expect(reviewCharge(input())).resolves.toMatchObject({ result: 'updated', status: 'verified' });
    });

    it('asks staff when a possible duplicate has a name that cannot be decrypted', async () => {
      const damaged = `${encryptChargeCreditor('Damaged').slice(0, -6)}AAAAAA`;
      arrange(charge({ accountNumberMasked: null }), [{ id: 'dc1' }], true, [existing({ creditorName: damaged })]);
      const { reviewCharge } = await import('@/lib/deletion-charge-store');
      const result = await reviewCharge(input());
      expect(result).toMatchObject({ code: 'POSSIBLE_DUPLICATE_CHARGE', possibleDuplicates: [{ creditorName: 'Name could not be read' }] });
      expect(JSON.stringify(result)).not.toContain(damaged);
    });

    it('does not record confirmed_different_account in audit details when no duplicate exists', async () => {
      const { ins } = arrange(charge(), [{ id: 'dc1' }], true, []);
      const { reviewCharge } = await import('@/lib/deletion-charge-store');
      await expect(reviewCharge(input({ confirmedDifferentFrom: ['dc-prev'] }))).resolves.toMatchObject({ result: 'updated', status: 'verified' });
      const details = JSON.parse(ins.values.mock.calls[0][0].details);
      expect(details).not.toHaveProperty('confirmed_different_account');
      expect(details).not.toHaveProperty('possible_duplicate_charge_ids');
    });

    it('scenario: undated account on two reports, a letter from each, then removed yields two charges and only the first verifies without confirmation', async () => {
      const { planDetection } = await vi.importActual<typeof import('@/lib/deletion-detection')>('@/lib/deletion-detection');
      const undatedRow = (id: string) => ({
        id,
        bureau: 'experian',
        creditorName: 'MIDLAND CREDIT MGMT',
        originalCreditor: null,
        accountNumber: 'XXXX1234',
        accountType: 'collection',
        accountStatus: 'collection',
        dateOpened: null,
        balance: 50000,
        isNegative: true,
      });
      const plan = planDetection({
        proofReport: { id: 'rep-3', bureau: 'experian', parseStatus: 'completed', parserReviewStatus: 'approved', reportDate: new Date('2026-03-01') },
        proofRows: [{
          id: 'other-acct', bureau: 'experian', creditorName: 'CHASE', originalCreditor: null,
          accountNumber: '****9999', accountType: 'credit_card', accountStatus: 'open',
          dateOpened: new Date('2020-01-01'), balance: 1000, isNegative: false,
        }],
        candidates: [
          {
            negativeItemId: 'ni-1', disputeId: 'd-1', disputeRound: 1, bureau: 'experian', itemType: 'collection',
            baselineReportId: 'rep-1', baseline: undatedRow('acct-1'), baselineReportDate: new Date('2026-01-01'),
            disputeSentAt: new Date('2026-01-05'), disputeResponseReceivedAt: null,
          },
          {
            negativeItemId: 'ni-2', disputeId: 'd-2', disputeRound: 2, bureau: 'experian', itemType: 'collection',
            baselineReportId: 'rep-2', baseline: undatedRow('acct-2'), baselineReportDate: new Date('2026-02-01'),
            disputeSentAt: new Date('2026-02-05'), disputeResponseReceivedAt: null,
          },
        ],
        existingIdentities: new Set(),
        prices: {
          credit_audit: 0,
          deletion: { collection: 10000, other: 10000 },
        },
        supersededBureaus: new Set(),
        guards: { legacyCutoff: null, termsLockedAt: new Date('2025-12-01') },
      });

      expect(plan.charges).toHaveLength(2);
      expect(plan.charges.map((c) => c.tradelineIdentity)).toEqual(['experian|item:ni-1', 'experian|item:ni-2']);

      // Persist both planned charges into an in-memory table (as persistDetectionPlan would), plus an unrelated client's verified charge.
      const storedCharges = [
        ...plan.charges.map((c, idx) => ({
          id: `dc-${idx + 1}`,
          clientId: 'c1',
          serviceEngagementId: 'e1',
          bureau: c.bureau,
          disputeRound: c.disputeRound,
          status: c.status as string,
          proofKind: 'report_absence' as const,
          proofReportId: 'rep-3',
          creditorName: encryptChargeCreditor(c.baseline.creditorName),
          accountNumberMasked: maskAccountNumber(c.baseline.accountNumber),
          matchSignals: c.matchSignals,
          detectedAt: new Date(`2026-03-0${idx + 1}T12:00:00.000Z`),
          invoiceLineItemId: null,
          reinsertionFlaggedAt: null,
        })),
        {
          id: 'dc-other-client',
          clientId: 'c-other',
          serviceEngagementId: 'e-other',
          bureau: 'experian' as const,
          disputeRound: 1,
          status: 'verified',
          proofKind: 'report_absence' as const,
          proofReportId: 'rep-other',
          creditorName: encryptChargeCreditor('MIDLAND CREDIT MGMT'),
          accountNumberMasked: 'XXXX1234',
          matchSignals: null,
          detectedAt: new Date('2026-02-10T12:00:00.000Z'),
          invoiceLineItemId: null,
          reinsertionFlaggedAt: null,
        },
      ];

      let activeChargeId = '';
      const audits: Array<Record<string, unknown>> = [];
      dbMock.select.mockImplementation((fields?: Record<string, unknown>) => {
        let table: unknown;
        const chain: Record<string, unknown> = {};
        const resolve = () => {
          if (table === creditReports) return [{ id: 'rep-3' }];
          if (table === serviceEngagements) return [{ id: 'e1' }];
          if (table === deletionCharges) {
            const keys = Object.keys(fields ?? {});
            // Duplicate-lookup query selects detectedAt alongside bureau/creditorName; peek/lock queries target activeChargeId.
            if (keys.includes('detectedAt') && !keys.includes('matchSignals')) {
              const target = storedCharges.find((row) => row.id === activeChargeId)!;
              return storedCharges.filter((row) =>
                row.clientId === target.clientId
                && row.bureau === target.bureau
                && row.id !== target.id
                && ['verified', 'invoiced', 'waived'].includes(row.status),
              );
            }
            if (keys.includes('disputeRound') && keys.includes('invoiceLineItemId')) {
              return storedCharges.filter((row) => row.serviceEngagementId === 'e1');
            }
            return storedCharges.filter((row) => row.id === activeChargeId);
          }
          return [];
        };
        for (const method of ['from', 'innerJoin', 'leftJoin', 'where', 'orderBy', 'limit', 'offset', 'for']) {
          chain[method] = vi.fn((arg: unknown) => {
            if (method === 'from') table = arg;
            return chain;
          });
        }
        chain.then = (onFulfilled: (v: unknown) => unknown, onRejected: (e: unknown) => unknown) =>
          Promise.resolve(resolve()).then(onFulfilled, onRejected);
        return chain;
      });
      dbMock.update.mockImplementation(() => {
        const chain = queryChain([{ id: activeChargeId }]);
        chain.set = vi.fn((patch: { status?: string }) => {
          const row = storedCharges.find((r) => r.id === activeChargeId);
          if (row && patch.status) row.status = patch.status;
          return chain;
        });
        return chain;
      });
      dbMock.insert.mockImplementation(() => {
        const chain = queryChain(undefined);
        chain.values = vi.fn((row: Record<string, unknown>) => {
          audits.push(row);
          return chain;
        });
        return chain;
      });

      const { reviewCharge } = await import('@/lib/deletion-charge-store');

      // 1. First charge verifies without confirmation (other client's verified charge does not interfere).
      activeChargeId = 'dc-1';
      await expect(reviewCharge(input({ chargeId: 'dc-1', acknowledgedFlag: true }))).resolves.toMatchObject({ result: 'updated', status: 'verified' });

      // 2. Second charge is refused without confirmation and exposes the first charge for comparison.
      activeChargeId = 'dc-2';
      await expect(reviewCharge(input({ chargeId: 'dc-2', acknowledgedFlag: true }))).resolves.toMatchObject({
        result: 'rejected',
        status: 409,
        code: 'POSSIBLE_DUPLICATE_CHARGE',
        possibleDuplicates: [expect.objectContaining({
          id: 'dc-1',
          round: 1,
          status: 'verified',
          creditorName: 'MIDLAND CREDIT MGMT',
          accountNumberMasked: 'XXXX1234',
        })],
      });

      // 3. Second charge verifies only after confirming it is a different account, and logs the confirmation + id.
      await expect(reviewCharge(input({ chargeId: 'dc-2', acknowledgedFlag: true, confirmedDifferentFrom: ['dc-1'] }))).resolves.toMatchObject({
        result: 'updated',
        status: 'verified',
      });
      const secondAudit = JSON.parse(String(audits[1].details));
      expect(secondAudit).toMatchObject({
        deletion_charge_id: 'dc-2',
        confirmed_different_account: true,
        possible_duplicate_charge_ids: ['dc-1'],
      });
    });
  });
});

describe('recordLetterProof', () => {
  const file = { buffer: Buffer.from('x'), name: 'letter.pdf', type: 'application/pdf' };
  const candidate = (o: object = {}) => ({
    baselineVersion: '1',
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
    detectionMock.assertPayPerDeleteEngagement.mockResolvedValue({ ok: true, clientId: 'c1' });
    detectionMock.loadBillingGuards.mockResolvedValue({ legacyCutoff: null, termsLockedAt: new Date('2024-01-01') });
    detectionMock.loadDisputeCandidates.mockResolvedValue([candidate()]);
    detectionMock.loadEngagementCandidates.mockResolvedValue({ candidates: [], skipped: [] });
    detectionMock.loadNewestCoveringReport.mockResolvedValue(null);
    dbMock.select.mockReturnValue(queryChain([{ id: 'b1', version: '1' }, { id: 'r9', version: '2' }]));
  });

  it('discards the uploaded letter when the baseline changed during upload', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'b1', version: '3' }]));
    const { recordLetterProof } = await import('@/lib/deletion-charge-store');
    await expect(recordLetterProof(base())).rejects.toThrow(/evidence changed/i);
    expect(dbMock.insert).not.toHaveBeenCalled();
    expect(deleteMock).toHaveBeenCalledWith('deletion-proof/c1/1-letter.pdf');
  });

  it('rejects an unsupported type or oversized file before any upload', async () => {
    const { recordLetterProof } = await import('@/lib/deletion-charge-store');
    await expect(recordLetterProof(base({ file: { ...file, type: 'image/gif' } }))).resolves.toMatchObject({ result: 'rejected', status: 400 });
    await expect(recordLetterProof(base({ file: { ...file, buffer: Buffer.alloc(10 * 1024 * 1024 + 1) } }))).resolves.toMatchObject({ result: 'rejected', status: 400 });
    expect(uploadMock).not.toHaveBeenCalled();
  });

  it('answers 409 BASELINE_REPORT_UNDER_REVIEW when the dispute baseline is a held re-parse', async () => {
    detectionMock.loadDisputeCandidates.mockResolvedValue([]);
    detectionMock.baselineUnderReview.mockResolvedValue(true);
    const { recordLetterProof } = await import('@/lib/deletion-charge-store');
    await expect(recordLetterProof(base())).resolves.toMatchObject({ result: 'rejected', status: 409, code: 'BASELINE_REPORT_UNDER_REVIEW' });
    expect(uploadMock).not.toHaveBeenCalled();
  });

  it('answers 409 MISSING_SEND_DATE, not 404, for a dispute with no recorded send date, and creates nothing', async () => {
    detectionMock.loadDisputeCandidates.mockResolvedValue([]);
    detectionMock.baselineUnderReview.mockResolvedValue(false);
    detectionMock.disputeMissingSendDate.mockResolvedValue(true);
    const { recordLetterProof } = await import('@/lib/deletion-charge-store');
    await expect(recordLetterProof(base())).resolves.toMatchObject({ result: 'rejected', status: 409, code: 'MISSING_SEND_DATE' });
    expect(uploadMock).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('rejects an item that is not in the client engagement', async () => {
    detectionMock.loadDisputeCandidates.mockResolvedValue([]);
    const { recordLetterProof } = await import('@/lib/deletion-charge-store');
    await expect(recordLetterProof(base())).resolves.toMatchObject({ result: 'rejected', status: 404, code: 'DISPUTE_NOT_FOUND' });
    expect(uploadMock).not.toHaveBeenCalled();
  });

  it('rejects an engagement that is not the client\'s', async () => {
    detectionMock.assertPayPerDeleteEngagement.mockResolvedValue({ ok: false, reason: 'engagement_not_found' });
    const { recordLetterProof } = await import('@/lib/deletion-charge-store');
    await expect(recordLetterProof(base())).resolves.toMatchObject({ status: 404, code: 'ENGAGEMENT_NOT_FOUND' });
    expect(uploadMock).not.toHaveBeenCalled();
  });

  it('rejects a client that is not on pay-per-delete even with locked terms', async () => {
    detectionMock.assertPayPerDeleteEngagement.mockResolvedValue({ ok: false, reason: 'not_pay_per_delete' });
    const { recordLetterProof } = await import('@/lib/deletion-charge-store');
    await expect(recordLetterProof(base())).resolves.toMatchObject({ result: 'rejected', status: 409, code: 'NOT_PAY_PER_DELETE' });
    expect(uploadMock).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('keeps the earliest round when two disputes share a tradeline and reports the skip', async () => {
    detectionMock.loadDisputeCandidates
      .mockResolvedValueOnce([candidate({ disputeId: 'd2', disputeRound: 2 })])
      .mockResolvedValueOnce([candidate({ disputeId: 'd1', disputeRound: 1 })]);
    const ins = queryChain([{ id: 'x' }]);
    dbMock.insert.mockReturnValue(ins);
    const { recordLetterProof } = await import('@/lib/deletion-charge-store');
    const result = await recordLetterProof(base({ items: [{ disputeId: 'd2' }, { disputeId: 'd1' }] }));
    expect(result).toMatchObject({ created: 1, skipped: [{ disputeId: 'd2', reason: 'duplicate_tradeline' }] });
    const rows = ins.values.mock.calls.map((c) => c[0]).filter((v) => v.proofKind === 'bureau_letter');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ disputeId: 'd1', disputeRound: 1 });
    expect(rows[0].creditorName).not.toBe('Midland');
  });

  it('keeps the earliest letter sent, even when its round is later', async () => {
    detectionMock.loadDisputeCandidates
      .mockResolvedValueOnce([candidate({ disputeId: 'd1', disputeRound: 1, disputeSentAt: new Date('2024-02-20') })])
      .mockResolvedValueOnce([candidate({ disputeId: 'd2', disputeRound: 2, disputeSentAt: new Date('2024-01-20') })]);
    dbMock.insert.mockReturnValue(queryChain([{ id: 'x' }]));
    const { recordLetterProof } = await import('@/lib/deletion-charge-store');
    await expect(recordLetterProof(base({ items: [{ disputeId: 'd1' }, { disputeId: 'd2' }] }))).resolves.toMatchObject({ created: 1, skipped: [{ disputeId: 'd1', reason: 'duplicate_tradeline' }] });
  });

  it('does not charge an account already charged under another of its items', async () => {
    const undated = { ...candidate().baseline, dateOpened: null };
    detectionMock.loadDisputeCandidates.mockResolvedValue([candidate({ baseline: undated, siblingItemIds: ['n1', 'n9'] })]);
    const { recordLetterProof } = await import('@/lib/deletion-charge-store');
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'b1', version: '1' }])).mockReturnValueOnce(queryChain([{ identity: 'experian|item:n9', status: 'needs_review' }]));
    await expect(recordLetterProof(base())).resolves.toMatchObject({ created: 0, skipped: [{ disputeId: 'd1', reason: 'already_charged' }] });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('reports an item skipped on conflict and deletes the upload when nothing was created', async () => {
    dbMock.insert.mockReturnValue(queryChain([]));
    const { recordLetterProof } = await import('@/lib/deletion-charge-store');
    await expect(recordLetterProof(base())).resolves.toMatchObject({ created: 0, skipped: [{ disputeId: 'd1', reason: 'already_charged' }] });
    expect(deleteMock).toHaveBeenCalledWith('deletion-proof/c1/1-letter.pdf');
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
    await expect(recordLetterProof(base())).resolves.toEqual({ result: 'created', created: 1, needsReview: 0, skipped: [] });
    expect(uploadMock).toHaveBeenCalledWith(file.buffer, 'letter.pdf', 'application/pdf', 'deletion-proof/c1');
    const values = ins.values.mock.calls.map((call) => call[0]).find((v) => v.proofKind === 'bureau_letter');
    expect(values).toMatchObject({ status: 'detected', amountCents: 5000, bureau: 'experian', proofDocumentName: 'letter.pdf', proofReportId: null, baselineReportId: 'b1' });
    expect(ins.onConflictDoNothing).toHaveBeenCalled();
  });

  it('refuses a dispute covering several accounts or bureaus unless staff say which one', async () => {
    detectionMock.loadDisputeCandidates.mockResolvedValue([candidate(), candidate({ bureau: 'equifax' }), candidate({ negativeItemId: 'n2' })]);
    const { recordLetterProof } = await import('@/lib/deletion-charge-store');
    await expect(recordLetterProof(base())).resolves.toMatchObject({ result: 'rejected', status: 400, code: 'ITEM_AMBIGUOUS' });
    await expect(recordLetterProof(base({ items: [{ disputeId: 'd1', bureau: 'transunion' }] }))).resolves.toMatchObject({ status: 404, code: 'DISPUTE_NOT_FOUND' });
    expect(uploadMock).not.toHaveBeenCalled();
  });

  it('charges only the account and bureau staff picked', async () => {
    detectionMock.loadDisputeCandidates.mockResolvedValue([candidate(), candidate({ bureau: 'equifax' })]);
    const ins = queryChain([{ id: 'x' }]);
    dbMock.insert.mockReturnValue(ins);
    const { recordLetterProof } = await import('@/lib/deletion-charge-store');
    await expect(recordLetterProof(base({ items: [{ disputeId: 'd1', negativeItemId: 'n1', bureau: 'equifax' }] }))).resolves.toMatchObject({ created: 1 });
    const rows = ins.values.mock.calls.map((call) => call[0]).filter((v) => v.proofKind === 'bureau_letter');
    expect(rows).toMatchObject([{ bureau: 'equifax', negativeItemId: 'n1' }]);
  });

  it('lists each unbilled account and bureau, and says how many were left out', async () => {
    detectionMock.loadEngagementCandidates.mockResolvedValue({
      candidates: [candidate(), candidate({ bureau: 'equifax' })],
      skipped: [{ negativeItemId: 'n5', bureau: null, reason: 'missing_send_date' }, { negativeItemId: 'n6', bureau: 'experian', reason: 'billing_evidence_unreadable' }],
    });
    const { tradelineIdentity } = await import('@/lib/deletion-matching');
    const { identity } = tradelineIdentity({ bureau: 'experian', row: candidate().baseline as never, negativeItemId: 'n1' });
    dbMock.select.mockReturnValueOnce(queryChain([{ identity, status: 'detected' }]));
    const { listLetterTargets } = await import('@/lib/deletion-charge-store');
    const listed = await listLetterTargets({ clientId: 'c1', engagementId: 'e1' });
    expect(listed).toMatchObject({ result: 'listed', items: [{ disputeId: 'd1', negativeItemId: 'n1', bureau: 'equifax', round: 1, creditorName: 'Midland' }], missingSendDate: 1, underReview: 0, unreadable: 1 });
    detectionMock.assertPayPerDeleteEngagement.mockResolvedValue({ ok: false, reason: 'engagement_not_found' });
    await expect(listLetterTargets({ clientId: 'other', engagementId: 'e1' })).resolves.toMatchObject({ result: 'rejected', status: 404 });
  });

  describe('a letter sent before the fee terms were locked', () => {
    const early = (o: object = {}) => candidate({ disputeId: 'early', disputeRound: 1, disputeSentAt: new Date('2023-12-20'), ...o });
    const later = (o: object = {}) => candidate({ disputeId: 'later', disputeRound: 2, disputeSentAt: new Date('2024-01-20'), ...o });

    it('gives way in the list to a later letter that can be billed', async () => {
      dbMock.select.mockReturnValue(queryChain([]));
      detectionMock.loadEngagementCandidates.mockResolvedValue({ candidates: [early(), later()], skipped: [] });
      const { listLetterTargets } = await import('@/lib/deletion-charge-store');
      const listed = await listLetterTargets({ clientId: 'c1', engagementId: 'e1' });
      expect(listed).toMatchObject({ result: 'listed', items: [{ disputeId: 'later', round: 2 }] });
      expect((listed as { items: unknown[] }).items).toHaveLength(1);
    });

    it('is refused, before any upload, when a later letter should be billed instead', async () => {
      detectionMock.loadDisputeCandidates.mockResolvedValue([early()]);
      detectionMock.loadEngagementCandidates.mockResolvedValue({ candidates: [early(), later()], skipped: [] });
      const { recordLetterProof } = await import('@/lib/deletion-charge-store');
      await expect(recordLetterProof(base())).resolves.toMatchObject({ result: 'rejected', status: 409, code: 'LATER_LETTER_APPLIES' });
      expect(uploadMock).not.toHaveBeenCalled();
      expect(dbMock.insert).not.toHaveBeenCalled();
    });

    it('keeps its charge when the later letter went out after the bureau had already removed the account', async () => {
      const removed = early({ disputeResponseReceivedAt: new Date('2024-01-15'), answeredDeleted: true });
      dbMock.select.mockReturnValueOnce(queryChain([]));
      detectionMock.loadEngagementCandidates.mockResolvedValue({ candidates: [removed, later()], skipped: [] });
      detectionMock.loadDisputeCandidates.mockResolvedValue([removed]);
      dbMock.insert.mockReturnValue(queryChain([{ id: 'x' }]));
      const { listLetterTargets, recordLetterProof } = await import('@/lib/deletion-charge-store');
      await expect(listLetterTargets({ clientId: 'c1', engagementId: 'e1' })).resolves.toMatchObject({ items: [{ disputeId: 'early' }] });
      await expect(recordLetterProof(base())).resolves.toMatchObject({ result: 'created', created: 1 });
      // Answered before the fee terms: the earlier removal is not billable work, so the later letter stands.
      dbMock.select.mockReturnValueOnce(queryChain([]));
      detectionMock.loadEngagementCandidates.mockResolvedValue({ candidates: [early({ disputeResponseReceivedAt: new Date('2023-12-28'), answeredDeleted: true }), later()], skipped: [] });
      await expect(listLetterTargets({ clientId: 'c1', engagementId: 'e1' })).resolves.toMatchObject({ items: [{ disputeId: 'later' }] });
    });

    it('is refused, before any upload, when the picked letter went out after the removal', async () => {
      const removed = early({ disputeResponseReceivedAt: new Date('2024-01-15'), answeredDeleted: true });
      detectionMock.loadEngagementCandidates.mockResolvedValue({ candidates: [removed, later()], skipped: [] });
      detectionMock.loadDisputeCandidates.mockResolvedValue([later()]);
      const { recordLetterProof } = await import('@/lib/deletion-charge-store');
      await expect(recordLetterProof(base())).resolves.toMatchObject({ result: 'rejected', status: 409, code: 'EARLIER_LETTER_APPLIES' });
      expect(uploadMock).not.toHaveBeenCalled();
    });

    it('goes to review when another letter at that bureau could not be read', async () => {
      detectionMock.loadDisputeCandidates.mockResolvedValue([early()]);
      const unreadable = (bureau: string) => ({ candidates: [early()], skipped: [{ negativeItemId: 'n9', bureau, reason: 'billing_evidence_unreadable' }] });
      dbMock.insert.mockReturnValue(queryChain([{ id: 'x' }]));
      const { recordLetterProof } = await import('@/lib/deletion-charge-store');
      detectionMock.loadEngagementCandidates.mockResolvedValue(unreadable('experian'));
      await expect(recordLetterProof(base())).resolves.toMatchObject({ created: 1, needsReview: 1 });
      detectionMock.loadEngagementCandidates.mockResolvedValue(unreadable('equifax'));
      await expect(recordLetterProof(base())).resolves.toMatchObject({ created: 1, needsReview: 0 });
    });

    it('still counts when it is the only letter, or the later one covers another bureau', async () => {
      detectionMock.loadDisputeCandidates.mockResolvedValue([early()]);
      detectionMock.loadEngagementCandidates.mockResolvedValue({ candidates: [early(), later({ bureau: 'equifax' })], skipped: [] });
      dbMock.insert.mockReturnValue(queryChain([{ id: 'x' }]));
      const { recordLetterProof } = await import('@/lib/deletion-charge-store');
      await expect(recordLetterProof(base())).resolves.toMatchObject({ result: 'created', created: 1 });
    });
  });

  it('sends a manual item charge to review even with a letter', async () => {
    detectionMock.loadDisputeCandidates.mockResolvedValue([candidate({ manual: true })]);
    const ins = queryChain([{ id: 'x' }]);
    dbMock.insert.mockReturnValue(ins);
    const { recordLetterProof } = await import('@/lib/deletion-charge-store');
    await expect(recordLetterProof(base())).resolves.toMatchObject({ created: 1, needsReview: 1 });
    const { readableMatchSignals } = await import('@/lib/db-encryption');
    const values = ins.values.mock.calls.map((call) => call[0]).find((v) => v.proofKind === 'bureau_letter');
    expect(values.status).toBe('needs_review');
    expect(values.matchSignals).not.toContain('manual_item');
    expect(JSON.parse(readableMatchSignals(values.matchSignals)!)).toMatchObject({ reviewReason: 'manual_item' });
  });

  it('flags needs_review when the newest approved report still shows the item', async () => {
    const c = candidate();
    detectionMock.loadNewestCoveringReport.mockResolvedValue({ id: 'r9', version: '2', reportDate: new Date('2024-02-01'), rows: [{ ...c.baseline, id: 'z' }] });
    const ins = queryChain([{ id: 'x' }]);
    dbMock.insert.mockReturnValue(ins);
    const { recordLetterProof } = await import('@/lib/deletion-charge-store');
    await expect(recordLetterProof(base())).resolves.toEqual({ result: 'created', created: 1, needsReview: 1, skipped: [] });
    const { readableMatchSignals } = await import('@/lib/db-encryption');
    const values = ins.values.mock.calls.map((call) => call[0]).find((v) => v.proofKind === 'bureau_letter');
    expect(values.status).toBe('needs_review');
    expect(values.matchSignals).not.toContain('letter_contradicted_by_report');
    expect(JSON.parse(readableMatchSignals(values.matchSignals)!)).toMatchObject({ reason: 'letter_contradicted_by_report', reviewReason: 'letter_contradicted_by_report', contradictingReportId: 'r9' });
  });

  it('keeps a doubtful price and typeChoices visible when the newer report also contradicts the letter', async () => {
    const c = candidate({ itemTypes: ['collection', 'charge_off'] });
    detectionMock.loadDisputeCandidates.mockResolvedValue([c]);
    detectionMock.loadNewestCoveringReport.mockResolvedValue({ id: 'r9', version: '2', reportDate: new Date('2024-02-01'), rows: [{ ...c.baseline, id: 'z' }] });
    const ins = queryChain([{ id: 'x' }]);
    dbMock.insert.mockReturnValue(ins);
    const { recordLetterProof } = await import('@/lib/deletion-charge-store');
    await recordLetterProof(base());
    const { readableMatchSignals } = await import('@/lib/db-encryption');
    const values = ins.values.mock.calls.map((call) => call[0]).find((v) => v.proofKind === 'bureau_letter');
    expect(JSON.parse(readableMatchSignals(values.matchSignals)!)).toMatchObject({
      reviewReason: 'letter_contradicted_by_report',
      priorReviewReason: 'item_types_disagree',
      typeChoices: [
        { itemType: 'collection', amountCents: 5000 },
        { itemType: 'charge_off', amountCents: 1000 },
      ],
    });
  });

  it('stores typeChoices on a letter charge with 2+ types, omits them for one type, and refuses non-positive choice prices', async () => {
    const { readableMatchSignals } = await import('@/lib/db-encryption');
    const { recordLetterProof } = await import('@/lib/deletion-charge-store');

    const singleIns = queryChain([{ id: 'x' }]);
    dbMock.insert.mockReturnValue(singleIns);
    await recordLetterProof(base());
    const singleValues = singleIns.values.mock.calls.map((call) => call[0]).find((v) => v.proofKind === 'bureau_letter');
    expect(JSON.parse(readableMatchSignals(singleValues.matchSignals)!)).not.toHaveProperty('typeChoices');

    pricesMock.mockResolvedValue({ deletion: { collection: 5000, charge_off: 7500, other: 1000 } });
    detectionMock.loadDisputeCandidates.mockResolvedValue([candidate({ itemTypes: ['collection', 'charge_off'] })]);
    const multiIns = queryChain([{ id: 'x' }]);
    dbMock.insert.mockReturnValue(multiIns);
    await expect(recordLetterProof(base())).resolves.toMatchObject({ created: 1, needsReview: 1 });
    const multiValues = multiIns.values.mock.calls.map((call) => call[0]).find((v) => v.proofKind === 'bureau_letter');
    expect(JSON.parse(readableMatchSignals(multiValues.matchSignals)!)).toMatchObject({
      reviewReason: 'item_types_disagree',
      typeChoices: [
        { itemType: 'collection', amountCents: 5000 },
        { itemType: 'charge_off', amountCents: 7500 },
      ],
    });

    pricesMock.mockResolvedValue({ deletion: { collection: 5000, charge_off: 0, other: 1000 } });
    await expect(recordLetterProof(base())).resolves.toMatchObject({ result: 'rejected', status: 409, code: 'FEE_TERMS_NOT_LOCKED' });
  });

  it('ignores a covering report that is not newer than the baseline', async () => {
    const c = candidate();
    detectionMock.loadNewestCoveringReport.mockResolvedValue({ id: 'b1', version: '1', reportDate: new Date('2024-01-01'), rows: [c.baseline] });
    const ins = queryChain([{ id: 'x' }]);
    dbMock.insert.mockReturnValue(ins);
    const { recordLetterProof } = await import('@/lib/deletion-charge-store');
    await expect(recordLetterProof(base())).resolves.toMatchObject({ created: 1, needsReview: 0 });
  });
});

describe('listCharges', () => {
  it('returns a readable creditor for encrypted charges alongside legacy plaintext', async () => {
    const { encrypt } = await import('@/lib/encryption');
    const { listCharges } = await import('@/lib/deletion-charge-store');
    dbMock.select.mockReturnValueOnce(queryChain([{ creditorName: encrypt('Bank') }, { creditorName: 'Legacy' }]));
    expect((await listCharges('c1')).map(row => row.creditorName)).toEqual(['Bank', 'Legacy']);
  });
  const RAW = '5555111122221234';

  it('still lists the other charges when one charge\'s match evidence cannot be read', async () => {
    const unreadable = `v3:retired_key:${'c'.repeat(24)}:${'d'.repeat(32)}:${'e'.repeat(32)}`;
    dbMock.select.mockReturnValueOnce(queryChain([
      { id: 'dc1', creditorName: 'Bank', matchSignals: unreadable },
      { id: 'dc2', creditorName: 'Other', matchSignals: JSON.stringify({ kind: 'gone' }) },
    ]));
    const { listCharges } = await import('@/lib/deletion-charge-store');
    const listed = await listCharges('c1');
    expect(listed[0]).toMatchObject({ id: 'dc1', matchSignals: null, matchSignalsUnreadable: true });
    expect(listed[1]).toMatchObject({ id: 'dc2', matchSignals: { kind: 'gone' } });
    expect(listed[1]).not.toHaveProperty('matchSignalsUnreadable');
    expect(JSON.stringify(listed)).not.toContain(unreadable);
  });

  it('never returns a raw account number', async () => {
    const row = {
      id: 'dc1', accountNumberMasked: RAW, disputeId: 'd1', serviceEngagementId: 'e1', creditLineItemId: null, refundPaymentId: null,
      matchSignals: JSON.stringify({
        kind: 'uncertain', reason: 'weak_candidate', proofReportId: 'r2', accountNumberCompared: RAW,
        signals: { digits: 'agree', creditor: 'agree', dateOpened: 'agree', balanceWithin10Percent: true, score: 90, accountNumber: RAW },
        classification: { kind: 'present', accountNumber: RAW, signals: { digits: 'agree', accountNumber: RAW } },
      }),
    };
    dbMock.select.mockReturnValue(queryChain([row]));
    const { listCharges } = await import('@/lib/deletion-charge-store');
    const [charge] = await listCharges('c1');
    expect(JSON.stringify(charge)).not.toContain(RAW);
    expect(charge.accountNumberMasked).toBe('****1234');
    expect(charge.matchSignals).toMatchObject({ kind: 'uncertain', reason: 'weak_candidate', signals: { digits: 'agree', score: 90 } });
    expect(charge).toMatchObject({ disputeId: 'd1', serviceEngagementId: 'e1' });
  });

  it('exposes parsed typeChoices on ChargeView, omits them when absent, and marks malformed typeChoices unreadable', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([
      {
        id: 'dc1',
        creditorName: 'Multi',
        matchSignals: JSON.stringify({
          kind: 'gone',
          reviewReason: 'item_types_disagree',
          accountNumberCompared: RAW,
          typeChoices: [
            { itemType: 'collection', amountCents: 15000 },
            { itemType: 'charge_off', amountCents: 20000 },
          ],
        }),
      },
      { id: 'dc2', creditorName: 'Single', matchSignals: JSON.stringify({ kind: 'gone' }) },
      { id: 'dc3', creditorName: 'Broken', matchSignals: JSON.stringify({ kind: 'gone', typeChoices: [{ itemType: 'collection', amountCents: 15000 }] }) },
    ]));
    const { listCharges } = await import('@/lib/deletion-charge-store');
    const listed = await listCharges('c1');
    expect(listed[0].typeChoices).toEqual([
      { itemType: 'collection', amountCents: 15000 },
      { itemType: 'charge_off', amountCents: 20000 },
    ]);
    expect(listed[0].matchSignals).toEqual({ kind: 'gone', reviewReason: 'item_types_disagree' });
    expect(JSON.stringify(listed[0])).not.toContain(RAW);
    expect(listed[1]).not.toHaveProperty('typeChoices');
    expect(listed[2]).toMatchObject({ id: 'dc3', matchSignals: null, matchSignalsUnreadable: true });
    expect(listed[2]).not.toHaveProperty('typeChoices');
  });

  it('marks a charge unreadable when its whole evidence is damaged, but not when it has none', async () => {
    dbMock.select.mockReturnValueOnce(queryChain(['{"kind":"go', '[]', '42', '', null].map((matchSignals, i) => ({ id: `dc${i}`, creditorName: 'Any', matchSignals }))));
    const { listCharges } = await import('@/lib/deletion-charge-store');
    expect((await listCharges('c1')).map((row) => row.matchSignalsUnreadable ?? false)).toEqual([true, true, true, true, false]);
  });

  it('keeps already-masked numbers and the review flags the UI reads', async () => {
    const row = { id: 'dc2', accountNumberMasked: '****9', matchSignals: JSON.stringify({ reviewReason: 'proof_report_rejected', proofReportRejected: true, accountNumberCompared: RAW }) };
    dbMock.select.mockReturnValue(queryChain([row]));
    const { listCharges } = await import('@/lib/deletion-charge-store');
    const [charge] = await listCharges('c1');
    expect(charge.accountNumberMasked).toBe('****9');
    expect(charge.matchSignals).toEqual({ reviewReason: 'proof_report_rejected', proofReportRejected: true });
  });
});

describe('publicMatchSignals', () => {
  it('passes the backfill context through but never the raw account number', async () => {
    const { publicMatchSignals } = await import('@/lib/deletion-charge-store');
    expect(publicMatchSignals({
      reviewReason: 'backfill', priorReviewReason: 'no_tradeline_identity', legacyInvoiceNumbers: ['INV-1'], source: 'backfill', accountNumberCompared: '5555111122221234',
    })).toEqual({ reviewReason: 'backfill', priorReviewReason: 'no_tradeline_identity', legacyInvoiceNumbers: ['INV-1'], source: 'backfill' });
  });

  it('passes staff corrections through with account numbers masked', async () => {
    const { publicMatchSignals } = await import('@/lib/deletion-charge-store');
    expect(publicMatchSignals({
      kind: 'gone',
      corrections: [
        { field: 'account_number', original: '5555111122221234', corrected: '5555111122229876', reason: 'Misread', at: '2026-12-01T00:00:00.000Z' },
        { field: 'creditor_name', original: 'MIDLND', corrected: 'MIDLAND', reason: 'Typo', at: '2026-12-02T00:00:00.000Z' },
        'not an entry',
      ],
    })).toEqual({
      kind: 'gone',
      corrections: [
        { field: 'account_number', original: '****1234', corrected: '****9876', reason: 'Misread', at: '2026-12-01T00:00:00.000Z' },
        { field: 'creditor_name', original: 'MIDLND', corrected: 'MIDLAND', reason: 'Typo', at: '2026-12-02T00:00:00.000Z' },
      ],
    });
  });
});
