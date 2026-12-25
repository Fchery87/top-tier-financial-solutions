import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';
import { READY_GATE_FACTS, gateRecordsFor } from '@/__tests__/fixtures/compliance-gate';

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  update: vi.fn(),
  persist: vi.fn(),
  resolveEngagement: vi.fn(),
  wrongService: vi.fn(),
  syncStatus: vi.fn(),
  recordFirst: vi.fn(),
  lockShared: vi.fn(),
  lockHistory: vi.fn(),
}));

vi.mock('@/db/client', () => ({ db: { transaction: mocks.transaction } }));
vi.mock('@/lib/compliance-gate-sync', () => ({ syncComplianceGateStatus: mocks.syncStatus }));
vi.mock('@/lib/disputes/history-lock', () => ({ lockClientDisputeHistory: mocks.lockHistory }));
vi.mock('@/lib/disputes/first-dispute-package', () => ({ recordFirstDisputePackage: mocks.recordFirst }));
vi.mock('@/lib/engagement-active', () => ({
  ENGAGEMENT_NOT_ACTIVE_CODE: 'ENGAGEMENT_NOT_ACTIVE',
  engagementWrongServiceResponse: mocks.wrongService,
  resolveSubmissionEngagement: mocks.resolveEngagement,
  lockRestorationEngagementShared: mocks.lockShared,
}));
vi.mock('@/lib/dispute-draft-generator', () => ({
  DisputeEngagementRefusedError: class extends Error {
    constructor(readonly response: NextResponse) { super('refused'); }
  },
  persistGeneratedDisputeDraft: mocks.persist,
}));

const dispute = { id: 'dispute-1', clientId: 'client-1', serviceEngagementId: 'eng-1', sentAt: null };
const sentAt = new Date('2026-03-10T00:00:00.000Z');
const submit = async (updateData: Record<string, unknown> = { status: 'sent', sentAt }, preflight?: { engagementId: string }) => {
  const { submitDispute } = await import('@/lib/disputes/create-and-submit');
  return submitDispute({ dispute, updateData, actorUserId: 'staff-1', preflight });
};
const refusal = async (promise: Promise<unknown>) => {
  const { disputeRefusalResponse } = await import('@/lib/disputes/create-and-submit');
  const error = await promise.then(() => null, (e) => e);
  expect(error).toBeTruthy();
  return disputeRefusalResponse(error)!;
};

beforeEach(() => {
  vi.resetAllMocks();
  const tx = { update: mocks.update };
  mocks.update.mockReturnValue({ set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }) });
  mocks.transaction.mockImplementation(async (fn: (t: unknown) => unknown) => fn(tx));
  mocks.resolveEngagement.mockResolvedValue({ engagementId: 'eng-1', response: null });
  mocks.syncStatus.mockResolvedValue({ records: gateRecordsFor(), inCancellationWindow: false });
  mocks.recordFirst.mockResolvedValue({ kind: 'created', event: { id: 'event-1' } });
  mocks.wrongService.mockResolvedValue(null);
  mocks.lockShared.mockResolvedValue(null);
  mocks.persist.mockResolvedValue({ disputeId: 'dispute-1', revision: 1, serviceEngagementId: 'eng-1' });
});

describe('submitDispute', () => {
  it('records the first package once, at the dispute sentAt, in the transaction that writes the dispute', async () => {
    const result = await submit();
    expect(result).toMatchObject({ serviceEngagementId: 'eng-1', firstPackage: { kind: 'created' } });
    expect(mocks.syncStatus).toHaveBeenCalledTimes(1);
    expect(mocks.recordFirst).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      engagementId: 'eng-1', clientId: 'client-1', disputeId: 'dispute-1', occurredAt: sentAt, recordedById: 'staff-1', requireRestoration: true,
    }));
    expect(mocks.recordFirst.mock.invocationCallOrder[0]).toBeLessThan(mocks.update.mock.invocationCallOrder[0]);
    expect(mocks.lockHistory).toHaveBeenCalledWith(expect.anything(), 'client-1');
    expect(mocks.lockHistory.mock.invocationCallOrder[0]).toBeLessThan(mocks.recordFirst.mock.invocationCallOrder[0]);
  });

  it('a second send creates no second event (the helper reports the existing one) and still writes the dispute', async () => {
    mocks.recordFirst.mockResolvedValue({ kind: 'existing', event: { id: 'event-1' } });
    const result = await submit();
    expect(result.firstPackage?.kind).toBe('existing');
    expect(mocks.update).toHaveBeenCalledTimes(1);
  });

  it('refuses 409 with the unmet blockers when the Compliance Gate is not cleared', async () => {
    mocks.syncStatus.mockResolvedValue({ records: gateRecordsFor(READY_GATE_FACTS, false), inCancellationWindow: false });
    const response = await refusal(submit());
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.code).toBe('COMPLIANCE_GATE_BLOCKED');
    expect(body.blocking_checks.length).toBeGreaterThan(0);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('refuses 409 inside the Cancellation Window', async () => {
    mocks.syncStatus.mockResolvedValue({ records: gateRecordsFor(), inCancellationWindow: true });
    const response = await refusal(submit());
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'CANCELLATION_WINDOW_OPEN', blocking_checks: ['cancellation_window_complete'] });
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.recordFirst).not.toHaveBeenCalled();
  });

  it('refuses 409 when there is no active engagement', async () => {
    mocks.resolveEngagement.mockResolvedValue({
      engagementId: null,
      response: NextResponse.json({ code: 'ENGAGEMENT_NOT_ACTIVE' }, { status: 409 }),
    });
    const response = await refusal(submit());
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'ENGAGEMENT_NOT_ACTIVE' });
    expect(mocks.syncStatus).not.toHaveBeenCalled();
  });

  it('refuses 409 when the engagement vanished before the gate sync', async () => {
    mocks.syncStatus.mockResolvedValue(null);
    const response = await refusal(submit());
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'ENGAGEMENT_NOT_ACTIVE' });
  });

  it('rolls back and refuses when the locked engagement was closed after the early check', async () => {
    mocks.recordFirst.mockResolvedValue({ kind: 'refused', response: NextResponse.json({ code: 'ENGAGEMENT_NOT_ACTIVE' }, { status: 409 }) });
    const response = await refusal(submit());
    expect(response.status).toBe(409);
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('binds a dispute without an engagement to the resolved one (service_engagement_id handoff)', async () => {
    const set = vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) });
    mocks.update.mockReturnValue({ set });
    mocks.resolveEngagement.mockResolvedValue({ engagementId: 'eng-9', response: null });
    const { submitDispute } = await import('@/lib/disputes/create-and-submit');
    await submitDispute({ dispute: { ...dispute, serviceEngagementId: null }, updateData: { status: 'sent', sentAt }, actorUserId: 'staff-1' });
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ serviceEngagementId: 'eng-9', status: 'sent' }));
  });
  it('re-evaluates the Compliance Gate and the Cancellation Window from records read after the lock is taken', async () => {
    await submit();
    const { afterLock } = mocks.recordFirst.mock.calls[0][1] as { afterLock: () => Promise<void> };
    expect(typeof afterLock).toBe('function');

    // Still cleared: passes, and the gate was read early, under the lock, and at the recorded send date.
    await expect(afterLock()).resolves.toBeUndefined();
    expect(mocks.syncStatus).toHaveBeenCalledTimes(3);

    // A cancellation or gate change that committed after the early check is caught under the lock.
    mocks.syncStatus.mockResolvedValue({ records: gateRecordsFor(READY_GATE_FACTS, false), inCancellationWindow: false });
    await expect(afterLock()).rejects.toMatchObject({ code: 'COMPLIANCE_GATE_BLOCKED' });
    mocks.syncStatus.mockResolvedValue({ records: gateRecordsFor(), inCancellationWindow: true });
    await expect(afterLock()).rejects.toMatchObject({ code: 'CANCELLATION_WINDOW_OPEN' });
  });

  it('a gate that turns blocked under the lock rolls the send back: no dispute update', async () => {
    mocks.recordFirst.mockImplementation(async (_tx: unknown, input: { afterLock: () => Promise<void> }) => {
      mocks.syncStatus.mockResolvedValue({ records: gateRecordsFor(READY_GATE_FACTS, false), inCancellationWindow: false });
      await input.afterLock();
      return { kind: 'created', event: { id: 'event-1' } };
    });
    const response = await refusal(submit());
    expect(response.status).toBe(409);
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('skips the preflight when the route already ran it', async () => {
    await submit({ status: 'sent', sentAt }, { engagementId: 'eng-1' });
    expect(mocks.resolveEngagement).not.toHaveBeenCalled();
    expect(mocks.syncStatus).not.toHaveBeenCalled();
    expect(mocks.recordFirst).toHaveBeenCalled();
  });

  it('assertSubmissionAllowed refuses without writing anything', async () => {
    const { assertSubmissionAllowed } = await import('@/lib/disputes/create-and-submit');
    mocks.syncStatus.mockResolvedValue({ records: gateRecordsFor(), inCancellationWindow: true });
    await expect(assertSubmissionAllowed(dispute)).rejects.toMatchObject({ code: 'CANCELLATION_WINDOW_OPEN' });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('a dispute that already has sentAt only gets an ownership check: no gate re-run, no event', async () => {
    mocks.syncStatus.mockResolvedValue({ records: gateRecordsFor(READY_GATE_FACTS, false), inCancellationWindow: true });
    const { submitDispute } = await import('@/lib/disputes/create-and-submit');
    const result = await submitDispute({
      dispute: { ...dispute, sentAt: new Date('2026-03-01T00:00:00.000Z') },
      updateData: { trackingNumber: 'NEW-1' },
      actorUserId: 'staff-1',
    });
    expect(result.firstPackage).toBeNull();
    expect(mocks.resolveEngagement).toHaveBeenCalledWith('eng-1', 'client-1');
    expect(mocks.syncStatus).not.toHaveBeenCalled();
    expect(mocks.recordFirst).not.toHaveBeenCalled();
    expect(mocks.lockShared).toHaveBeenCalled();
    expect(mocks.update).toHaveBeenCalledTimes(1);
  });

  it('a sent dispute whose engagement is no longer the client\'s own active one is still refused', async () => {
    mocks.resolveEngagement.mockResolvedValue({
      engagementId: null,
      response: NextResponse.json({ code: 'ENGAGEMENT_NOT_ACTIVE' }, { status: 409 }),
    });
    const { submitDispute } = await import('@/lib/disputes/create-and-submit');
    const response = await refusal(submitDispute({
      dispute: { ...dispute, sentAt: new Date('2026-03-01T00:00:00.000Z') }, updateData: {}, actorUserId: 'staff-1',
    }));
    expect(response.status).toBe(409);
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('refuses 409 STALE_HISTORY_ANSWER inside afterLock before writing when a bureau draft history answer is stale', async () => {
    const { STALE_HISTORY_ANSWER_CODE, STALE_HISTORY_ANSWER_MESSAGE } = await import('@/lib/disputes/draft-history-freshness');
    const { submitDispute } = await import('@/lib/disputes/create-and-submit');
    mocks.recordFirst.mockImplementation(async (tx: unknown, input: { afterLock: (t: unknown) => Promise<void> }) => {
      await input.afterLock(tx);
      return { kind: 'created', event: { id: 'event-1' } };
    });
    const staleSnapshot = JSON.stringify({
      version: 1,
      reasonCodes: ['wrong_balance'],
      items: [{
        id: 'item-1',
        kind: 'tradeline',
        bureau: 'experian',
        creditorName: 'Alpha',
        // Older stored answer without dispute id is always refused at send time.
        bureauTemplateFacts: JSON.stringify({ earlierResult: 'verified' }),
      }],
    });
    const response = await refusal(submitDispute({
      dispute: { ...dispute, bureau: 'experian', letterContextSnapshot: staleSnapshot },
      updateData: { status: 'sent', sentAt },
      actorUserId: 'staff-1',
    }));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ code: STALE_HISTORY_ANSWER_CODE, error: STALE_HISTORY_ANSWER_MESSAGE });
    expect(mocks.update).not.toHaveBeenCalled();
  });
});

describe('createDisputeDraft', () => {
  const draft = { clientId: 'client-1', bureau: 'equifax', letterContent: 'x' } as never;

  it('hands back the engagement the dispute was bound to (service_engagement_id handoff)', async () => {
    const { createDisputeDraft } = await import('@/lib/disputes/create-and-submit');
    const result = await createDisputeDraft(draft);
    expect(mocks.persist).toHaveBeenCalledWith(draft);
    expect(mocks.wrongService).not.toHaveBeenCalled();
    expect(result).toMatchObject({ disputeId: 'dispute-1', serviceEngagementId: 'eng-1' });
  });

  it('still drafts while the Cancellation Window is open (drafting never touches the gate)', async () => {
    const { createDisputeDraft } = await import('@/lib/disputes/create-and-submit');
    await createDisputeDraft(draft);
    expect(mocks.syncStatus).not.toHaveBeenCalled();
    expect(mocks.persist).toHaveBeenCalled();
  });

  it('keeps an explicit engagement after validating it, and refuses a wrong-service or foreign one', async () => {
    const { createDisputeDraft } = await import('@/lib/disputes/create-and-submit');
    await createDisputeDraft({ ...(draft as object), serviceEngagementId: 'eng-2' } as never);
    expect(mocks.wrongService).toHaveBeenCalledWith('eng-2', 'client-1', undefined);
    expect(mocks.persist).toHaveBeenCalledWith(expect.objectContaining({ serviceEngagementId: 'eng-2' }));

    mocks.persist.mockClear();
    mocks.wrongService.mockResolvedValue(NextResponse.json({ code: 'ENGAGEMENT_WRONG_SERVICE' }, { status: 409 }));
    const response = await refusal(createDisputeDraft({ ...(draft as object), serviceEngagementId: 'eng-3' } as never));
    expect(response.status).toBe(409);
    expect(mocks.persist).not.toHaveBeenCalled();
  });

  it('refuses to create a dispute as sent or submitted (400)', async () => {
    const { createDisputeDraft } = await import('@/lib/disputes/create-and-submit');
    for (const status of ['sent', 'submitted']) {
      const response = await refusal(createDisputeDraft({ ...(draft as object), status } as never));
      expect(response.status).toBe(400);
    }
    expect(mocks.persist).not.toHaveBeenCalled();
  });
});
