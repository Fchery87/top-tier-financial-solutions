import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { adminUser } from '@/__tests__/fixtures/capability';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const billingMock = vi.hoisted(() => ({ runPostImportBilling: vi.fn() }));
const storeMock = vi.hoisted(() => ({ reviewParserReport: vi.fn() }));

vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/post-import-billing', () => billingMock);
vi.mock('@/lib/parser-review-store', () => storeMock);
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }));

const context = { params: Promise.resolve({ id: 'rep-1' }) };
const post = (body: unknown) => new NextRequest('http://localhost/x', { method: 'POST', body: JSON.stringify(body) });

describe('parser review route', () => {
  beforeEach(() => {
    vi.resetAllMocks();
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

  it('approve records the decision with the actor and runs post-import billing', async () => {
    storeMock.reviewParserReport.mockResolvedValue({ result: 'updated', parserReviewStatus: 'approved' });
    const { POST } = await import('@/app/api/workspace/credit-reports/[id]/parser-review/route');
    const response = await POST(post({ decision: 'approve' }), context);
    await expect(response.json()).resolves.toEqual({ parser_review_status: 'approved' });
    expect(storeMock.reviewParserReport).toHaveBeenCalledWith({ reportId: 'rep-1', decision: 'approve', actorUserId: adminUser.id, now: expect.any(Date) });
    expect(billingMock.runPostImportBilling).toHaveBeenCalledWith({ reportId: 'rep-1', now: expect.any(Date) });
  });

  it('maps a store refusal to its status and does not run billing', async () => {
    storeMock.reviewParserReport.mockResolvedValue({ result: 'rejected', status: 409, code: 'PARSE_NOT_COMPLETED', error: 'nope' });
    const { POST } = await import('@/app/api/workspace/credit-reports/[id]/parser-review/route');
    expect((await POST(post({ decision: 'approve' }), context)).status).toBe(409);
    expect(billingMock.runPostImportBilling).not.toHaveBeenCalled();
  });

  it('reject does not run billing', async () => {
    storeMock.reviewParserReport.mockResolvedValue({ result: 'updated', parserReviewStatus: 'rejected' });
    const { POST } = await import('@/app/api/workspace/credit-reports/[id]/parser-review/route');
    const response = await POST(post({ decision: 'reject' }), context);
    await expect(response.json()).resolves.toEqual({ parser_review_status: 'rejected' });
    expect(billingMock.runPostImportBilling).not.toHaveBeenCalled();
  });
});
