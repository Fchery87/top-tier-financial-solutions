import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { adminUser } from '@/__tests__/fixtures/capability';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const belongsMock = vi.hoisted(() => vi.fn());
const runMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/client-fee-terms-store', () => ({ engagementBelongsToClient: belongsMock }));
vi.mock('@/lib/deletion-detection', () => ({ runBackfillDetection: runMock }));

const context = { params: Promise.resolve({ id: 'client-1' }) };
const post = (body: unknown) => new NextRequest('http://localhost/x', { method: 'POST', body: JSON.stringify(body), headers: { 'x-forwarded-for': '9.9.9.9' } });

describe('backfill route', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue(adminUser);
    belongsMock.mockResolvedValue(true);
  });

  it('requires billing:client', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { POST } = await import('@/app/api/workspace/clients/[id]/deletion-charges/backfill/route');
    expect((await POST(post({ engagementId: 'e1' }), context)).status).toBe(403);
    expect(requireCapabilityMock).toHaveBeenCalledWith('billing:client');
    expect(runMock).not.toHaveBeenCalled();
  });

  it('rejects a body without an engagement id', async () => {
    const { POST } = await import('@/app/api/workspace/clients/[id]/deletion-charges/backfill/route');
    expect((await POST(post({}), context)).status).toBe(400);
    expect(runMock).not.toHaveBeenCalled();
  });

  it('returns 404 for an engagement of another client', async () => {
    belongsMock.mockResolvedValue(false);
    const { POST } = await import('@/app/api/workspace/clients/[id]/deletion-charges/backfill/route');
    expect((await POST(post({ engagementId: 'e9' }), context)).status).toBe(404);
    expect(belongsMock).toHaveBeenCalledWith('e9', 'client-1');
    expect(runMock).not.toHaveBeenCalled();
  });

  it('runs the backfill with the actor and ip and returns created and skipped', async () => {
    runMock.mockResolvedValue({ result: 'ran', created: 2, skipped: [{ disputeId: 'd3', reason: 'still_present' }] });
    const { POST } = await import('@/app/api/workspace/clients/[id]/deletion-charges/backfill/route');
    const response = await POST(post({ engagementId: 'e1' }), context);
    expect(runMock).toHaveBeenCalledWith(expect.objectContaining({ engagementId: 'e1', clientId: 'client-1', actorUserId: adminUser.id, ipAddress: '9.9.9.9' }));
    await expect(response.json()).resolves.toEqual({ created: 2, skipped: [{ disputeId: 'd3', reason: 'still_present' }] });
  });

  it('maps an ineligible engagement to 409', async () => {
    runMock.mockResolvedValue({ result: 'skipped', reason: 'not_pay_per_delete' });
    const { POST } = await import('@/app/api/workspace/clients/[id]/deletion-charges/backfill/route');
    const response = await POST(post({ engagementId: 'e1' }), context);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: 'NOT_PAY_PER_DELETE' });
  });

  it('refuses unreliable evidence without exposing the matching input', async () => {
    const { BillingEvidenceError } = await import('@/lib/billing-evidence');
    runMock.mockRejectedValue(new BillingEvidenceError('synthetic-private-value'));
    const { POST } = await import('@/app/api/workspace/clients/[id]/deletion-charges/backfill/route');
    const response = await POST(post({ engagementId: 'e1' }), context);
    expect(response.status).toBe(409);
    expect(await response.text()).not.toContain('synthetic-private-value');
  });
});
