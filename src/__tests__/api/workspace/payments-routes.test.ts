import { beforeEach, describe, expect, it, vi } from 'vitest';

const sessionMock = vi.hoisted(() => ({ requireCapability: vi.fn() }));
const collectMock = vi.hoisted(() => ({ collectInvoice: vi.fn() }));
const outcomeMock = vi.hoisted(() => ({ markDeposited: vi.fn(), markSettled: vi.fn(), markReturned: vi.fn(), cancelPending: vi.fn() }));
const authMock = vi.hoisted(() => ({ revokeBankAuthorization: vi.fn() }));
const overviewMock = vi.hoisted(() => ({ loadClientPayments: vi.fn() }));
vi.mock('@/lib/admin-session', () => sessionMock);
vi.mock('@/lib/capability-denial', () => ({ capabilityDeniedResponse: (res: Response) => res }));
vi.mock('@/lib/payments/collect-invoice', () => collectMock);
vi.mock('@/lib/payments/attempt-outcomes', () => outcomeMock);
vi.mock('@/lib/payments/authorization-store', () => authMock);
vi.mock('@/lib/payments/payments-overview', () => overviewMock);

import { POST as collect } from '@/app/api/workspace/clients/[id]/payments/collect/route';
import { POST as outcome } from '@/app/api/workspace/clients/[id]/payments/attempts/[attemptId]/route';
import { DELETE as revoke } from '@/app/api/workspace/clients/[id]/payments/authorizations/[authId]/route';
import { GET as overview } from '@/app/api/workspace/clients/[id]/payments/route';

const json = (body: unknown, method = 'POST') => new Request('http://x', { method, body: JSON.stringify(body) }) as never;
const admin = { id: 'u1', email: 'a@b.c', role: 'admin' };
const collectBody = { invoiceId: 'i', method: 'demand_draft', expectedAmountCents: 25000 };

describe('staff payments routes', () => {
  beforeEach(() => vi.resetAllMocks());

  it('collect needs payments:collect', async () => {
    sessionMock.requireCapability.mockResolvedValue(null);
    const res = await collect(json(collectBody), { params: Promise.resolve({ id: 'c1' }) });
    expect(res.status).toBe(403);
    expect(sessionMock.requireCapability).toHaveBeenCalledWith('payments:collect');
  });

  it('collect never accepts an amount from the caller', async () => {
    sessionMock.requireCapability.mockResolvedValue(admin);
    collectMock.collectInvoice.mockResolvedValue({ result: 'created', attemptId: 'att-1', method: 'demand_draft', amountCents: 25000, status: 'pending', holdUntil: new Date('2027-03-11T00:00:00.000Z') });
    const res = await collect(json({ ...collectBody, amountCents: 1 }), { params: Promise.resolve({ id: 'c1' }) });
    expect(res.status).toBe(400);
    expect(collectMock.collectInvoice).not.toHaveBeenCalled();
  });

  it('collect requires the confirmed amount as a positive whole number of cents', async () => {
    sessionMock.requireCapability.mockResolvedValue(admin);
    for (const body of [
      { invoiceId: 'i', method: 'demand_draft' },
      { ...collectBody, expectedAmountCents: 0 },
      { ...collectBody, expectedAmountCents: 250.5 },
      { ...collectBody, expectedAmountCents: '25000' },
    ]) {
      expect((await collect(json(body), { params: Promise.resolve({ id: 'c1' }) })).status).toBe(400);
    }
    expect(collectMock.collectInvoice).not.toHaveBeenCalled();
  });

  it('collect passes the confirmed amount through and maps AMOUNT_CHANGED to 409', async () => {
    sessionMock.requireCapability.mockResolvedValue(admin);
    collectMock.collectInvoice.mockResolvedValueOnce({ result: 'refused', code: 'AMOUNT_CHANGED', reason: 'The amount changed since you opened this page. Reload and confirm again' });
    const res = await collect(json(collectBody), { params: Promise.resolve({ id: 'c1' }) });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ code: 'AMOUNT_CHANGED', error: 'The amount changed since you opened this page. Reload and confirm again' });
    expect(collectMock.collectInvoice).toHaveBeenCalledWith(expect.objectContaining({ invoiceId: 'i', method: 'demand_draft', expectedAmountCents: 25000, clientId: 'c1' }));
  });

  it('collect maps refusals to 409 and unknown invoices to 404', async () => {
    sessionMock.requireCapability.mockResolvedValue(admin);
    collectMock.collectInvoice.mockResolvedValueOnce({ result: 'refused', code: 'HOLD_ACTIVE', reason: 'wait' });
    expect((await collect(json(collectBody), { params: Promise.resolve({ id: 'c1' }) })).status).toBe(409);
    collectMock.collectInvoice.mockResolvedValueOnce({ result: 'refused', code: 'NOT_FOUND', reason: 'x' });
    expect((await collect(json(collectBody), { params: Promise.resolve({ id: 'c1' }) })).status).toBe(404);
  });

  it('outcomes need payments:record_outcome and dispatch by action', async () => {
    sessionMock.requireCapability.mockResolvedValue(admin);
    outcomeMock.markReturned.mockResolvedValue({ result: 'ok' });
    const res = await outcome(json({ action: 'mark_returned', returnCode: 'DRAFT_NSF' }), { params: Promise.resolve({ id: 'c1', attemptId: 'att-1' }) });
    expect(res.status).toBe(200);
    expect(sessionMock.requireCapability).toHaveBeenCalledWith('payments:record_outcome');
    expect(outcomeMock.markReturned).toHaveBeenCalledWith(expect.objectContaining({ attemptId: 'att-1', clientId: 'c1', returnCode: 'DRAFT_NSF' }));
  });

  it('outcomes reject an unknown action and a bad settle date', async () => {
    sessionMock.requireCapability.mockResolvedValue(admin);
    expect((await outcome(json({ action: 'refund_everything' }), { params: Promise.resolve({ id: 'c1', attemptId: 'a' }) })).status).toBe(400);
    expect((await outcome(json({ action: 'mark_settled', receivedAt: 'nope' }), { params: Promise.resolve({ id: 'c1', attemptId: 'a' }) })).status).toBe(400);
  });

  it('revoke needs a reason and the record_outcome capability', async () => {
    sessionMock.requireCapability.mockResolvedValue(admin);
    expect((await revoke(json({}, 'DELETE'), { params: Promise.resolve({ id: 'c1', authId: 'a1' }) })).status).toBe(400);
    authMock.revokeBankAuthorization.mockResolvedValue({ result: 'revoked' });
    expect((await revoke(json({ reason: 'Client called' }, 'DELETE'), { params: Promise.resolve({ id: 'c1', authId: 'a1' }) })).status).toBe(200);
    expect(authMock.revokeBankAuthorization).toHaveBeenCalledWith(expect.objectContaining({ by: 'staff', reason: 'Client called', clientId: 'c1' }));
  });

  it('overview needs billing:client', async () => {
    sessionMock.requireCapability.mockResolvedValue(null);
    expect((await overview(new Request('http://x') as never, { params: Promise.resolve({ id: 'c1' }) })).status).toBe(403);
    expect(sessionMock.requireCapability).toHaveBeenCalledWith('billing:client');
  });

  const ctx = { params: Promise.resolve({ id: 'c1', attemptId: 'att-1' }) };

  it('outcome and revoke routes return 403 without the capability', async () => {
    sessionMock.requireCapability.mockResolvedValue(null);
    expect((await outcome(json({ action: 'mark_deposited' }), ctx)).status).toBe(403);
    expect((await revoke(json({ reason: 'Client called' }, 'DELETE'), { params: Promise.resolve({ id: 'c1', authId: 'a1' }) })).status).toBe(403);
  });

  it('dispatches deposited, settled (as a Date) and cancel', async () => {
    sessionMock.requireCapability.mockResolvedValue(admin);
    outcomeMock.markDeposited.mockResolvedValue({ result: 'ok' });
    outcomeMock.markSettled.mockResolvedValue({ result: 'ok' });
    outcomeMock.cancelPending.mockResolvedValue({ result: 'ok' });
    expect((await outcome(json({ action: 'mark_deposited' }), ctx)).status).toBe(200);
    expect(outcomeMock.markDeposited).toHaveBeenCalledWith(expect.objectContaining({ attemptId: 'att-1', clientId: 'c1' }));
    expect((await outcome(json({ action: 'mark_settled', receivedAt: '2027-03-10T00:00:00.000Z' }), ctx)).status).toBe(200);
    expect(outcomeMock.markSettled).toHaveBeenCalledWith(expect.objectContaining({ receivedAt: new Date('2027-03-10T00:00:00.000Z') }));
    expect((await outcome(json({ action: 'mark_settled', receivedAt: '2027-03-10' }), ctx)).status).toBe(200);
    expect((await outcome(json({ action: 'cancel', reason: 'Client asked' }), ctx)).status).toBe(200);
    expect(outcomeMock.cancelPending).toHaveBeenCalledWith(expect.objectContaining({ reason: 'Client asked' }));
  });

  it('threads paperDestroyed through a cancel and rejects a non-boolean', async () => {
    sessionMock.requireCapability.mockResolvedValue(admin);
    outcomeMock.cancelPending.mockResolvedValue({ result: 'ok' });
    expect((await outcome(json({ action: 'cancel', reason: 'Shredded', paperDestroyed: true }), ctx)).status).toBe(200);
    expect(outcomeMock.cancelPending).toHaveBeenCalledWith(expect.objectContaining({ reason: 'Shredded', paperDestroyed: true }));
    expect((await outcome(json({ action: 'cancel', reason: 'Shredded', paperDestroyed: 'yes' }), ctx)).status).toBe(400);
    expect((await outcome(json({ action: 'mark_deposited', paperDestroyed: true }), ctx)).status).toBe(400);
    expect(outcomeMock.cancelPending).toHaveBeenCalledTimes(1);
  });

  it('maps outcome rejections to 404 and 409', async () => {
    sessionMock.requireCapability.mockResolvedValue(admin);
    outcomeMock.markDeposited.mockResolvedValueOnce({ result: 'rejected', code: 'NOT_FOUND', reason: 'x' });
    expect((await outcome(json({ action: 'mark_deposited' }), ctx)).status).toBe(404);
    outcomeMock.markDeposited.mockResolvedValueOnce({ result: 'rejected', code: 'WRONG_STATE', reason: 'x' });
    expect((await outcome(json({ action: 'mark_deposited' }), ctx)).status).toBe(409);
  });

  it('rejects extra keys and bad dates with a fixed message', async () => {
    sessionMock.requireCapability.mockResolvedValue(admin);
    expect((await outcome(json({ action: 'mark_deposited', amountCents: 1 }), ctx)).status).toBe(400);
    for (const receivedAt of ['2027', '1']) {
      const res = await outcome(json({ action: 'mark_settled', receivedAt }), ctx);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Invalid request' });
    }
    expect(outcomeMock.markSettled).not.toHaveBeenCalled();
  });

  it('overview returns the loaded payments', async () => {
    sessionMock.requireCapability.mockResolvedValue(admin);
    overviewMock.loadClientPayments.mockResolvedValue({ enabled: true, invoices: [] });
    const res = await overview(new Request('http://x') as never, { params: Promise.resolve({ id: 'c1' }) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ enabled: true, invoices: [] });
    expect(overviewMock.loadClientPayments).toHaveBeenCalledWith('c1', expect.any(Date));
  });
});
