import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { adminUser } from '@/__tests__/fixtures/capability';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const storeMock = vi.hoisted(() => ({
  listFeeSchedules: vi.fn(), createDraftSchedule: vi.fn(), updateDraftPrices: vi.fn(), activateSchedule: vi.fn(),
}));

vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/fee-schedule-store', () => storeMock);
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }));

describe('fee schedule routes', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue(adminUser);
  });

  it('refuses without billing:system', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { POST } = await import('@/app/api/workspace/billing/fee-schedules/route');
    const response = await POST(new NextRequest('http://localhost/x', { method: 'POST', body: '{}' }));
    expect(requireCapabilityMock).toHaveBeenCalledWith('billing:system');
    expect(response.status).toBe(403);
    expect(storeMock.createDraftSchedule).not.toHaveBeenCalled();
  });

  it('rejects prices without an other price', async () => {
    const { POST } = await import('@/app/api/workspace/billing/fee-schedules/route');
    const response = await POST(new NextRequest('http://localhost/x', {
      method: 'POST',
      body: JSON.stringify({ name: 'Standard', prices: { deletion: { collection: 15000 } } }),
    }));
    expect(response.status).toBe(400);
    expect(storeMock.createDraftSchedule).not.toHaveBeenCalled();
  });

  it('creates a draft', async () => {
    storeMock.createDraftSchedule.mockResolvedValue({ result: 'created', id: 's-1', version: 2 });
    const { POST } = await import('@/app/api/workspace/billing/fee-schedules/route');
    const response = await POST(new NextRequest('http://localhost/x', {
      method: 'POST',
      body: JSON.stringify({ name: 'Standard', prices: { deletion: { other: 10000 } } }),
    }));
    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({ id: 's-1', version: 2 });
  });

  it('maps NOT_DRAFT to 409 on activate', async () => {
    storeMock.activateSchedule.mockResolvedValue({ result: 'rejected', status: 409, code: 'NOT_DRAFT', error: 'Only a draft can be activated' });
    const { POST } = await import('@/app/api/workspace/billing/fee-schedules/[id]/route');
    const response = await POST(
      new NextRequest('http://localhost/x', { method: 'POST', body: JSON.stringify({ action: 'activate' }) }),
      { params: Promise.resolve({ id: 's-1' }) },
    );
    expect(response.status).toBe(409);
  });

  it('updates draft prices and refuses without capability', async () => {
    storeMock.updateDraftPrices.mockResolvedValue({ result: 'updated' });
    const { PUT } = await import('@/app/api/workspace/billing/fee-schedules/[id]/route');
    const ok = await PUT(
      new NextRequest('http://localhost/x', { method: 'PUT', body: JSON.stringify({ prices: { deletion: { other: 5000 } } }) }),
      { params: Promise.resolve({ id: 's-1' }) },
    );
    expect(ok.status).toBe(200);
    requireCapabilityMock.mockResolvedValue(null);
    const denied = await PUT(
      new NextRequest('http://localhost/x', { method: 'PUT', body: '{}' }),
      { params: Promise.resolve({ id: 's-1' }) },
    );
    expect(denied.status).toBe(403);
  });
});
