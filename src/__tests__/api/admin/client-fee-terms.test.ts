import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { adminUser } from '@/__tests__/fixtures/capability';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const storeMock = vi.hoisted(() => ({
  engagementBelongsToClient: vi.fn(), loadCurrentTerms: vi.fn(), createDraftTerms: vi.fn(), updateDraftTerms: vi.fn(), supersedeTerms: vi.fn(),
}));

vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/client-fee-terms-store', () => storeMock);
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }));

const context = { params: Promise.resolve({ id: 'client-1' }) };
const req = (method: string, body?: unknown, url = 'http://localhost/x') =>
  new NextRequest(url, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

describe('client fee terms route', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue(adminUser);
    storeMock.engagementBelongsToClient.mockResolvedValue(true);
  });

  it('refuses without billing:client', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { POST } = await import('@/app/api/workspace/clients/[id]/fee-terms/route');
    const response = await POST(req('POST', { engagementId: 'e1' }), context);
    expect(requireCapabilityMock).toHaveBeenCalledWith('billing:client');
    expect(response.status).toBe(403);
    expect(storeMock.createDraftTerms).not.toHaveBeenCalled();
  });

  it('returns the current terms', async () => {
    storeMock.loadCurrentTerms.mockResolvedValue({ id: 't1', status: 'draft' });
    const { GET } = await import('@/app/api/workspace/clients/[id]/fee-terms/route');
    const response = await GET(req('GET', undefined, 'http://localhost/x?engagementId=e1'), context);
    expect(storeMock.loadCurrentTerms).toHaveBeenCalledWith('e1');
    await expect(response.json()).resolves.toEqual({ terms: { id: 't1', status: 'draft' } });
  });

  it('creates a draft for the client', async () => {
    storeMock.createDraftTerms.mockResolvedValue({ result: 'created', id: 't1' });
    const { POST } = await import('@/app/api/workspace/clients/[id]/fee-terms/route');
    const response = await POST(req('POST', { engagementId: 'e1' }), context);
    expect(response.status).toBe(201);
    expect(storeMock.createDraftTerms).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'client-1', engagementId: 'e1' }));
  });

  it('revises locked terms and maps a refusal to 409', async () => {
    storeMock.supersedeTerms.mockResolvedValue({ result: 'rejected', status: 409, code: 'NOT_LOCKED', error: 'Only locked fee terms can be revised' });
    const { POST } = await import('@/app/api/workspace/clients/[id]/fee-terms/route');
    const response = await POST(req('POST', { engagementId: 'e1', action: 'revise' }), context);
    expect(response.status).toBe(409);
    expect(storeMock.supersedeTerms).toHaveBeenCalledWith('e1', expect.any(Date), adminUser.id);
    expect(storeMock.createDraftTerms).not.toHaveBeenCalled();
  });

  it('rejects invalid prices with 400', async () => {
    const { PUT } = await import('@/app/api/workspace/clients/[id]/fee-terms/route');
    const response = await PUT(req('PUT', { engagementId: 'e1', prices: { deletion: { collection: 15000 } } }), context);
    expect(response.status).toBe(400);
    expect(storeMock.updateDraftTerms).not.toHaveBeenCalled();
  });

  it('maps LOCKED to 409 on update', async () => {
    storeMock.updateDraftTerms.mockResolvedValue({ result: 'rejected', status: 409, code: 'LOCKED', error: 'Locked fee terms cannot be edited' });
    const { PUT } = await import('@/app/api/workspace/clients/[id]/fee-terms/route');
    const response = await PUT(req('PUT', { engagementId: 'e1', prices: { deletion: { other: 10000 } } }), context);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: 'LOCKED' });
  });

  it('updates a draft', async () => {
    storeMock.updateDraftTerms.mockResolvedValue({ result: 'updated' });
    const { PUT } = await import('@/app/api/workspace/clients/[id]/fee-terms/route');
    const response = await PUT(req('PUT', { engagementId: 'e1', prices: { deletion: { other: 10000 } } }), context);
    expect(response.status).toBe(200);
  });

  it('returns 404 when the engagement belongs to another client', async () => {
    storeMock.engagementBelongsToClient.mockResolvedValue(false);
    const { GET, POST, PUT } = await import('@/app/api/workspace/clients/[id]/fee-terms/route');

    const get = await GET(req('GET', undefined, 'http://localhost/x?engagementId=e9'), context);
    const revise = await POST(req('POST', { engagementId: 'e9', action: 'revise' }), context);
    const put = await PUT(req('PUT', { engagementId: 'e9', prices: { deletion: { other: 10000 } } }), context);

    expect([get.status, revise.status, put.status]).toEqual([404, 404, 404]);
    expect(storeMock.engagementBelongsToClient).toHaveBeenCalledWith('e9', 'client-1');
    expect(storeMock.loadCurrentTerms).not.toHaveBeenCalled();
    expect(storeMock.supersedeTerms).not.toHaveBeenCalled();
    expect(storeMock.updateDraftTerms).not.toHaveBeenCalled();
  });
});
