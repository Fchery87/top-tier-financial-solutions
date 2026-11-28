import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { adminUser } from '@/__tests__/fixtures/capability';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const storeMock = vi.hoisted(() => ({ resolveReinsertion: vi.fn() }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/reinsertion-check', () => storeMock);

const context = { params: Promise.resolve({ id: 'dc1' }) };
const post = (body: unknown) =>
  new NextRequest('http://localhost/x', { method: 'POST', body: JSON.stringify(body), headers: { 'x-forwarded-for': '9.9.9.9' } });

describe('POST /api/workspace/deletion-charges/[id]/reinsertion', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue(adminUser);
  });

  it('refuses without billing:client', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { POST } = await import('@/app/api/workspace/deletion-charges/[id]/reinsertion/route');
    const response = await POST(post({ clientId: 'client-1', action: 'confirm' }), context);
    expect(response.status).toBe(403);
    expect(requireCapabilityMock).toHaveBeenCalledWith('billing:client');
    expect(storeMock.resolveReinsertion).not.toHaveBeenCalled();
  });

  it('rejects an invalid body and a dismiss without a reason', async () => {
    const { POST } = await import('@/app/api/workspace/deletion-charges/[id]/reinsertion/route');
    expect((await POST(post({ clientId: 'client-1', action: 'undo' }), context)).status).toBe(400);
    expect((await POST(post({ clientId: 'client-1', action: 'dismiss', reason: '  ' }), context)).status).toBe(400);
    expect(storeMock.resolveReinsertion).not.toHaveBeenCalled();
  });

  it('confirms with the actor and ip and returns the new status', async () => {
    storeMock.resolveReinsertion.mockResolvedValue({ result: 'updated', status: 'reversed' });
    const { POST } = await import('@/app/api/workspace/deletion-charges/[id]/reinsertion/route');
    const response = await POST(post({ clientId: 'client-1', action: 'confirm', reason: 'Back on Experian' }), context);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: 'reversed' });
    expect(storeMock.resolveReinsertion).toHaveBeenCalledWith(expect.objectContaining({
      chargeId: 'dc1', clientId: 'client-1', action: 'confirm', reason: 'Back on Experian', actorUserId: adminUser.id, ipAddress: '9.9.9.9',
    }));
  });

  it('passes the refund for settle_by_refund', async () => {
    storeMock.resolveReinsertion.mockResolvedValue({ result: 'updated', status: 'reversed' });
    const { POST } = await import('@/app/api/workspace/deletion-charges/[id]/reinsertion/route');
    await POST(post({ clientId: 'client-1', action: 'settle_by_refund', refundPaymentId: 'pay-9' }), context);
    expect(storeMock.resolveReinsertion).toHaveBeenCalledWith(expect.objectContaining({ action: 'settle_by_refund', refundPaymentId: 'pay-9' }));
  });

  it.each([
    ['NOT_FLAGGED', 409],
    ['REFUND_NOT_FOUND', 400],
    ['NOT_REVERSED', 409],
    ['CHARGE_NOT_FOUND', 404],
    ['REFUND_INSUFFICIENT', 409],
    ['REFUND_NOT_ELIGIBLE', 409],
  ])('maps %s to %i', async (code, status) => {
    storeMock.resolveReinsertion.mockResolvedValue({ result: 'rejected', status, code, error: 'no' });
    const { POST } = await import('@/app/api/workspace/deletion-charges/[id]/reinsertion/route');
    const response = await POST(post({ clientId: 'client-1', action: 'confirm' }), context);
    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toEqual({ code, error: 'no' });
  });

  it('returns the invoice to void first when the invoice is unpaid', async () => {
    storeMock.resolveReinsertion.mockResolvedValue({ result: 'rejected', status: 409, code: 'INVOICE_UNPAID_VOID_FIRST', error: 'Void first', invoiceId: 'inv-1' });
    const { POST } = await import('@/app/api/workspace/deletion-charges/[id]/reinsertion/route');
    const response = await POST(post({ clientId: 'client-1', action: 'confirm' }), context);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ code: 'INVOICE_UNPAID_VOID_FIRST', error: 'Void first', invoice_id: 'inv-1' });
  });
});
