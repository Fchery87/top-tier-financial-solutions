import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { adminUser } from '@/__tests__/fixtures/capability';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const billingMock = vi.hoisted(() => ({ runPostImportBilling: vi.fn() }));
const dbState = vi.hoisted(() => ({ report: { id: 'rep-1', parseStatus: 'completed' } as { id: string; parseStatus: string } | undefined, setCalls: [] as unknown[] }));

vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/post-import-billing', () => billingMock);
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }));
vi.mock('@/db/client', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => (dbState.report ? [dbState.report] : []) }) }) }),
    update: () => ({ set: (values: unknown) => { dbState.setCalls.push(values); return { where: async () => undefined }; } }),
  },
}));

const context = { params: Promise.resolve({ id: 'rep-1' }) };
const post = (body: unknown) => new NextRequest('http://localhost/x', { method: 'POST', body: JSON.stringify(body) });

describe('parser review route', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    dbState.report = { id: 'rep-1', parseStatus: 'completed' };
    dbState.setCalls = [];
    requireCapabilityMock.mockResolvedValue(adminUser);
  });

  it('refuses without disputes:write', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { POST } = await import('@/app/api/workspace/credit-reports/[id]/parser-review/route');
    const response = await POST(post({ decision: 'approve' }), context);
    expect(requireCapabilityMock).toHaveBeenCalledWith('disputes:write');
    expect(response.status).toBe(403);
    expect(billingMock.runPostImportBilling).not.toHaveBeenCalled();
  });

  it('returns 400 for an unknown decision', async () => {
    const { POST } = await import('@/app/api/workspace/credit-reports/[id]/parser-review/route');
    expect((await POST(post({ decision: 'maybe' }), context)).status).toBe(400);
    expect(billingMock.runPostImportBilling).not.toHaveBeenCalled();
  });

  it('approve sets the status and runs post-import billing', async () => {
    const { POST } = await import('@/app/api/workspace/credit-reports/[id]/parser-review/route');
    const response = await POST(post({ decision: 'approve' }), context);
    await expect(response.json()).resolves.toEqual({ parser_review_status: 'approved' });
    expect(dbState.setCalls).toEqual([{ parserReviewStatus: 'approved' }]);
    expect(billingMock.runPostImportBilling).toHaveBeenCalledWith({ reportId: 'rep-1', now: expect.any(Date) });
  });

  it('refuses to approve a parse that did not complete', async () => {
    dbState.report = { id: 'rep-1', parseStatus: 'failed' };
    const { POST } = await import('@/app/api/workspace/credit-reports/[id]/parser-review/route');
    expect((await POST(post({ decision: 'approve' }), context)).status).toBe(409);
    expect(dbState.setCalls).toEqual([]);
    expect(billingMock.runPostImportBilling).not.toHaveBeenCalled();
  });

  it('reject does not run billing', async () => {
    const { POST } = await import('@/app/api/workspace/credit-reports/[id]/parser-review/route');
    const response = await POST(post({ decision: 'reject' }), context);
    await expect(response.json()).resolves.toEqual({ parser_review_status: 'rejected' });
    expect(billingMock.runPostImportBilling).not.toHaveBeenCalled();
  });
});
