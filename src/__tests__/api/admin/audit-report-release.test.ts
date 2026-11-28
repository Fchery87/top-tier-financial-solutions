import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { adminUser } from '@/__tests__/fixtures/capability';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const releaseMock = vi.hoisted(() => vi.fn());
const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn() }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/audit-report-release', () => ({ releaseAuditReport: releaseMock }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/audit-report', () => ({
  generateAuditReportHTML: () => '<html></html>',
  calculateProjectedScoreIncrease: () => 10,
}));

const context = { params: Promise.resolve({ id: 'r1' }) };
const clientContext = { params: Promise.resolve({ id: 'c1' }) };
const post = (body?: unknown) =>
  new NextRequest('http://localhost/x', { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body), headers: { 'x-forwarded-for': '9.9.9.9' } });

describe('POST /api/workspace/audit-reports/[id]/release', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue(adminUser);
  });

  it('requires clients:write', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { POST } = await import('@/app/api/workspace/audit-reports/[id]/release/route');
    expect((await POST(post(), context)).status).toBe(403);
    expect(requireCapabilityMock).toHaveBeenCalledWith('clients:write');
    expect(releaseMock).not.toHaveBeenCalled();
  });

  it('releases with the actor and ip', async () => {
    releaseMock.mockResolvedValue({ result: 'released', servicesRenderedEventId: 'ev1' });
    const { POST } = await import('@/app/api/workspace/audit-reports/[id]/release/route');
    const response = await POST(post(), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'released', services_rendered_event_id: 'ev1' });
    expect(releaseMock).toHaveBeenCalledWith(expect.objectContaining({ reportId: 'r1', actorUserId: adminUser.id, ipAddress: '9.9.9.9' }));
  });

  it('returns 409 ALREADY_RELEASED and 404 NOT_FOUND', async () => {
    const { POST } = await import('@/app/api/workspace/audit-reports/[id]/release/route');
    releaseMock.mockResolvedValueOnce({ result: 'rejected', status: 409, code: 'ALREADY_RELEASED', error: 'x' });
    const conflict = await POST(post(), context);
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).code).toBe('ALREADY_RELEASED');
    releaseMock.mockResolvedValueOnce({ result: 'rejected', status: 404, code: 'NOT_FOUND', error: 'x' });
    expect((await POST(post(), context)).status).toBe(404);
  });
});

describe('POST /api/workspace/clients/[id]/audit-report', () => {
  const client = { id: 'c1', firstName: 'A', lastName: 'B', email: 'a@b.c', phone: null };
  function setup(engagement: unknown[] | null) {
    const insertChain = queryChain(undefined);
    dbMock.insert.mockReturnValue(insertChain);
    dbMock.select.mockReturnValueOnce(queryChain([client]));
    if (engagement) dbMock.select.mockReturnValueOnce(queryChain(engagement));
    dbMock.select.mockReturnValue(queryChain([]));
    return insertChain;
  }
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue(adminUser);
  });

  it('saves as draft even when the client sends a released status', async () => {
    const insertChain = setup(null);
    const { POST } = await import('@/app/api/workspace/clients/[id]/audit-report/route');
    const response = await POST(post({ releaseStatus: 'released', release_status: 'released' }), clientContext);
    expect(response.status).toBe(201);
    const values = insertChain.values.mock.calls[0][0];
    expect(values.releaseStatus).toBe('draft');
    expect(values.releasedAt).toBeUndefined();
    expect(values.releasedById).toBeUndefined();
    expect(values.serviceEngagementId).toBeNull();
  });

  it('stores a credit audit engagement belonging to the client', async () => {
    const insertChain = setup([{ id: 'e1', serviceType: 'credit_audit' }]);
    const { POST } = await import('@/app/api/workspace/clients/[id]/audit-report/route');
    const response = await POST(post({ service_engagement_id: 'e1' }), clientContext);
    expect(response.status).toBe(201);
    expect(insertChain.values.mock.calls[0][0].serviceEngagementId).toBe('e1');
  });

  it('rejects an engagement of another client', async () => {
    setup([]);
    const { POST } = await import('@/app/api/workspace/clients/[id]/audit-report/route');
    const response = await POST(post({ service_engagement_id: 'e-other' }), clientContext);
    expect(response.status).toBe(404);
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('rejects a non credit audit engagement', async () => {
    setup([{ id: 'e1', serviceType: 'credit_restoration' }]);
    const { POST } = await import('@/app/api/workspace/clients/[id]/audit-report/route');
    const response = await POST(post({ service_engagement_id: 'e1' }), clientContext);
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe('ENGAGEMENT_NOT_CREDIT_AUDIT');
    expect(dbMock.insert).not.toHaveBeenCalled();
  });
});
