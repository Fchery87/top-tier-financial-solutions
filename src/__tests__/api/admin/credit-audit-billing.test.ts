vi.mock('@/lib/client-workspace/client-active', () => import('@/__tests__/fixtures/client-active-open'));
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const dbMock = vi.hoisted(() => ({
  select: vi.fn(),
  insert: vi.fn(),
}));

const requireCapabilityMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({
  db: dbMock,
}));

vi.mock('@/lib/admin-session', () => ({
  requireCapability: requireCapabilityMock,
}));

vi.mock('next/headers', () => ({
  headers: vi.fn().mockResolvedValue(new Headers({ 'x-forwarded-for': '127.0.0.1' })),
}));

describe('POST /api/workspace/billing credit audit engagement billing', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1', email: 'staff@example.com', role: 'staff' });
  });

  it('requires credit audit invoices to use a separate credit audit engagement', async () => {
    const { POST } = await import('@/app/api/workspace/billing/route');

    dbMock.select.mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{ id: 'engagement-1', serviceType: 'credit_restoration' }]),
        }),
      }),
    });

    const response = await POST(new NextRequest('http://localhost/api/workspace/billing', {
      method: 'POST',
      body: JSON.stringify({
        type: 'invoice',
        clientId: 'client-1',
        serviceEngagementId: 'engagement-1',
        invoiceServiceType: 'credit_audit',
        amount: 15000,
        servicesRendered: [{ event_type: 'credit_audit_report_reviewed' }],
      }),
    }));
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(requireCapabilityMock).toHaveBeenCalledWith('billing:client');
    expect(body).toMatchObject({
      code: 'CREDIT_AUDIT_ENGAGEMENT_REQUIRED',
      error: 'Credit Audit invoices require a separate Credit Audit engagement',
    });
    expect(dbMock.insert).not.toHaveBeenCalled();
  }, 30000);

  it('denies a billing mutation without billing:client', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { POST } = await import('@/app/api/workspace/billing/route');

    const response = await POST(new NextRequest('http://localhost/api/workspace/billing', {
      method: 'POST',
      body: JSON.stringify({ type: 'fee_config', name: 'Monthly', feeModel: 'monthly', amount: 10000 }),
    }));

    expect(response.status).toBe(403);
    expect(requireCapabilityMock).toHaveBeenCalledWith('billing:client');
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('answers 410 for the retired legacy fee configuration and billing profile records', async () => {
    const { POST } = await import('@/app/api/workspace/billing/route');

    for (const type of ['fee_config', 'billing_profile']) {
      const response = await POST(new NextRequest('http://localhost/api/workspace/billing', {
        method: 'POST',
        body: JSON.stringify({ type, clientId: 'client-1', feeConfigId: 'fee-1', name: 'Monthly', feeModel: 'monthly', amount: 10000 }),
      }));
      expect(response.status).toBe(410);
    }
    expect(dbMock.insert).not.toHaveBeenCalled();
    expect(dbMock.select).not.toHaveBeenCalled();
  });
});
