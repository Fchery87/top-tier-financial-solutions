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

describe('staff payments routes', () => {
  beforeEach(() => vi.resetAllMocks());

  it('collect needs payments:collect', async () => {
    sessionMock.requireCapability.mockResolvedValue(null);
    const res = await collect(json({ invoiceId: 'i', method: 'demand_draft' }), { params: Promise.resolve({ id: 'c1' }) });
    expect(res.status).toBe(403);
    expect(sessionMock.requireCapability).toHaveBeenCalledWith('payments:collect');
  });

  it('collect never accepts an amount from the caller', async () => {
    sessionMock.requireCapability.mockResolvedValue(admin);
    collectMock.collectInvoice.mockResolvedValue({ result: 'created', attemptId: 'att-1', method: 'demand_draft', amountCents: 25000, status: 'pending', holdUntil: new Date('2027-03-11T00:00:00.000Z') });
    const res = await collect(json({ invoiceId: 'i', method: 'demand_draft', amountCents: 1 }), { params: Promise.resolve({ id: 'c1' }) });
    expect(res.status).toBe(400);
    expect(collectMock.collectInvoice).not.toHaveBeenCalled();
  });

  it('collect maps refusals to 409 and unknown invoices to 404', async () => {
    sessionMock.requireCapability.mockResolvedValue(admin);
    collectMock.collectInvoice.mockResolvedValueOnce({ result: 'refused', code: 'HOLD_ACTIVE', reason: 'wait' });
    expect((await collect(json({ invoiceId: 'i', method: 'demand_draft' }), { params: Promise.resolve({ id: 'c1' }) })).status).toBe(409);
    collectMock.collectInvoice.mockResolvedValueOnce({ result: 'refused', code: 'NOT_FOUND', reason: 'x' });
    expect((await collect(json({ invoiceId: 'i', method: 'demand_draft' }), { params: Promise.resolve({ id: 'c1' }) })).status).toBe(404);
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
});
