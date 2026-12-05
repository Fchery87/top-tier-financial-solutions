// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const storeMock = vi.hoisted(() => ({ listClientRequests: vi.fn(), openRequest: vi.fn(), cancelRequest: vi.fn() }));

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/client-requests/store', () => storeMock);

import { GET, POST } from '@/app/api/workspace/clients/[id]/requests/route';
import { DELETE } from '@/app/api/workspace/clients/[id]/requests/[requestId]/route';

const listContext = { params: Promise.resolve({ id: 'client-1' }) };
const itemContext = { params: Promise.resolve({ id: 'client-1', requestId: 'req-1' }) };

function postRequest(body: unknown) {
  return new NextRequest('http://localhost/api/workspace/clients/client-1/requests', { method: 'POST', body: JSON.stringify(body) });
}
const deleteRequest = () => new NextRequest('http://localhost/api/workspace/clients/client-1/requests/req-1', { method: 'DELETE' });

const requestRow = {
  id: 'req-1', clientId: 'client-1', serviceEngagementId: 'eng-1', kind: 'upload_document', documentType: 'government_id',
  disputeRound: null, status: 'open', requestedAt: new Date('2026-12-01T12:00:00Z'), requestedById: 'staff-1', remindersSent: 1,
  lastReminderAt: new Date('2026-12-03T12:00:00Z'), escalatedAt: null, escalationTaskId: null, fulfilledAt: null, fulfilledByKind: null,
  createdAt: new Date('2026-12-01T12:00:00Z'), updatedAt: new Date('2026-12-01T12:00:00Z'),
};

beforeEach(() => {
  vi.resetAllMocks();
  requireCapabilityMock.mockResolvedValue({ id: 'staff-1' });
});

describe('GET client requests', () => {
  it('refuses without clients:read', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const response = await GET(new NextRequest('http://localhost/x'), listContext);
    expect(response.status).toBe(403);
    expect(requireCapabilityMock).toHaveBeenCalledWith('clients:read');
    expect(storeMock.listClientRequests).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown client', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([]));
    const response = await GET(new NextRequest('http://localhost/x'), listContext);
    expect(response.status).toBe(404);
  });

  it('lists the client requests from the store', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'client-1' }]));
    storeMock.listClientRequests.mockResolvedValue([requestRow]);
    const response = await GET(new NextRequest('http://localhost/x'), listContext);
    expect(response.status).toBe(200);
    expect(storeMock.listClientRequests).toHaveBeenCalledWith('client-1');
    expect((await response.json()).items).toEqual([expect.objectContaining({
      id: 'req-1', kind: 'upload_document', status: 'open', document_type: 'government_id', reminders_sent: 1,
      requested_at: '2026-12-01T12:00:00.000Z', last_reminder_at: '2026-12-03T12:00:00.000Z',
    })]);
  });
});

describe('POST client request', () => {
  it('refuses without clients:write', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const response = await POST(postRequest({ kind: 'upload_document', documentType: 'government_id' }), listContext);
    expect(response.status).toBe(403);
    expect(requireCapabilityMock).toHaveBeenCalledWith('clients:write');
  });

  it('rejects other kinds and unknown document types', async () => {
    expect((await POST(postRequest({ kind: 'sign_agreement' }), listContext)).status).toBe(400);
    expect((await POST(postRequest({ kind: 'upload_document', documentType: 'selfie' }), listContext)).status).toBe(400);
    expect(storeMock.openRequest).not.toHaveBeenCalled();
  });

  it('refuses an engagement that belongs to another client', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'client-1' }]))
      .mockReturnValueOnce(queryChain([]));
    const response = await POST(postRequest({ kind: 'upload_document', documentType: 'government_id', engagementId: 'eng-other' }), listContext);
    expect(response.status).toBe(404);
    expect((await response.json()).code).toBe('ENGAGEMENT_NOT_FOUND');
    expect(storeMock.openRequest).not.toHaveBeenCalled();
  });

  it('opens a staff request for the URL client', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'client-1' }]))
      .mockReturnValueOnce(queryChain([{ id: 'eng-1' }]));
    storeMock.openRequest.mockResolvedValue({ result: 'opened', id: 'req-new' });
    const response = await POST(postRequest({ kind: 'upload_document', documentType: 'proof_of_address', engagementId: 'eng-1' }), listContext);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ id: 'req-new' });
    expect(storeMock.openRequest).toHaveBeenCalledWith({
      clientId: 'client-1', engagementId: 'eng-1', kind: 'upload_document', documentType: 'proof_of_address', requestedById: 'staff-1', now: expect.any(Date),
    });
  });

  it('returns 409 with the existing id when the same request is already waiting', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'client-1' }]));
    storeMock.openRequest.mockResolvedValue({ result: 'exists', id: 'req-old' });
    const response = await POST(postRequest({ kind: 'upload_document', documentType: 'government_id' }), listContext);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'REQUEST_EXISTS', id: 'req-old' });
  });
});

describe('DELETE client request', () => {
  it('refuses without clients:write', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const response = await DELETE(deleteRequest(), itemContext);
    expect(response.status).toBe(403);
    expect(requireCapabilityMock).toHaveBeenCalledWith('clients:write');
    expect(storeMock.cancelRequest).not.toHaveBeenCalled();
  });

  it('cancels with the URL client so another client\'s request cannot be touched', async () => {
    storeMock.cancelRequest.mockResolvedValue({ result: 'cancelled' });
    const response = await DELETE(deleteRequest(), itemContext);
    expect(response.status).toBe(200);
    expect(storeMock.cancelRequest).toHaveBeenCalledWith({ clientId: 'client-1', requestId: 'req-1', actorUserId: 'staff-1', now: expect.any(Date) });
  });

  it('maps not_found to 404 and a closed request to 409', async () => {
    storeMock.cancelRequest.mockResolvedValueOnce({ result: 'not_found' });
    expect((await DELETE(deleteRequest(), itemContext)).status).toBe(404);
    storeMock.cancelRequest.mockResolvedValueOnce({ result: 'not_waiting', status: 'fulfilled' });
    const closed = await DELETE(deleteRequest(), itemContext);
    expect(closed.status).toBe(409);
    expect((await closed.json()).code).toBe('REQUEST_CLOSED');
  });
});
