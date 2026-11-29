// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), update: vi.fn(), insert: vi.fn(), transaction: vi.fn() }));
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const triggerAutomationMock = vi.hoisted(() => vi.fn());
const syncGateMock = vi.hoisted(() => vi.fn());
const activityMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/email-service', () => ({ triggerAutomation: triggerAutomationMock }));
vi.mock('@/lib/compliance-gate-sync', () => ({ syncComplianceGate: syncGateMock }));
vi.mock('@/lib/admin-activity', () => ({ recordAdminActivity: activityMock }));
vi.mock('@/lib/r2-storage', () => ({ uploadToR2: vi.fn(), deleteFromR2: vi.fn() }));

import { POST } from '@/app/api/workspace/clients/[id]/documents/[documentId]/review/route';
import { GET } from '@/app/api/workspace/clients/[id]/documents/route';

const context = { params: Promise.resolve({ id: 'client-1', documentId: 'doc-1' }) };

function reviewRequest(body: unknown) {
  return new NextRequest('http://localhost/api/workspace/clients/client-1/documents/doc-1/review', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

function docRow(reviewStatus: string) {
  return [{ id: 'doc-1', documentType: 'government_id', reviewStatus }];
}

describe('POST document review', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1' });
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
    dbMock.update.mockReturnValue(queryChain([{ id: 'doc-1' }]));
    syncGateMock.mockResolvedValue([]);
    triggerAutomationMock.mockResolvedValue(undefined);
    activityMock.mockResolvedValue(undefined);
  });

  it('refuses without clients:write', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const response = await POST(reviewRequest({ decision: 'accept' }), context);
    expect(response.status).toBe(403);
    expect(requireCapabilityMock).toHaveBeenCalledWith('clients:write');
    expect(dbMock.select).not.toHaveBeenCalled();
  });

  it('rejects an unknown decision', async () => {
    const response = await POST(reviewRequest({ decision: 'maybe' }), context);
    expect(response.status).toBe(400);
  });

  it('returns 404 when the document is not this client\'s', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([]));
    const response = await POST(reviewRequest({ decision: 'accept' }), context);
    expect(response.status).toBe(404);
  });

  it('maps a missing reason to 400', async () => {
    dbMock.select.mockReturnValueOnce(queryChain(docRow('pending_review')));
    const response = await POST(reviewRequest({ decision: 'reject', reason: '  ' }), context);
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe('REASON_REQUIRED');
    expect(dbMock.update).not.toHaveBeenCalled();
  });

  it('maps an already reviewed document to 409', async () => {
    dbMock.select.mockReturnValueOnce(queryChain(docRow('rejected')));
    const response = await POST(reviewRequest({ decision: 'accept' }), context);
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('ALREADY_REVIEWED');
  });

  it('returns 409 when another reviewer got there first (conditional update matches nothing)', async () => {
    dbMock.select.mockReturnValueOnce(queryChain(docRow('pending_review')));
    dbMock.update.mockReturnValue(queryChain([]));
    const response = await POST(reviewRequest({ decision: 'accept' }), context);
    expect(response.status).toBe(409);
    expect(syncGateMock).not.toHaveBeenCalled();
  });

  it('accepts a document as the staff user and resyncs the gate', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain(docRow('pending_review')))
      .mockReturnValueOnce(queryChain([{ id: 'eng-1' }]));
    const response = await POST(reviewRequest({ decision: 'accept' }), context);
    expect(response.status).toBe(200);
    expect((await response.json()).review_status).toBe('accepted');
    const updateChain = dbMock.update.mock.results[0].value;
    expect(updateChain.set).toHaveBeenCalledWith(expect.objectContaining({
      reviewStatus: 'accepted',
      reviewedById: 'staff-1',
      rejectionReason: null,
    }));
    expect(syncGateMock).toHaveBeenCalledWith('eng-1', expect.any(Date));
    expect(activityMock).toHaveBeenCalledWith(dbMock, expect.objectContaining({ action: 'client_document.accepted', actorUserId: 'staff-1' }));
    expect(triggerAutomationMock).not.toHaveBeenCalled();
  });

  it('rejects with a reason, triggers document_rejected and resyncs the gate', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain(docRow('accepted')))
      .mockReturnValueOnce(queryChain([{ id: 'eng-1' }]));
    const response = await POST(reviewRequest({ decision: 'reject', reason: ' ID expired ' }), context);
    expect(response.status).toBe(200);
    expect((await response.json()).review_status).toBe('rejected');
    expect(triggerAutomationMock).toHaveBeenCalledWith('document_rejected', 'client-1', {
      document_type_label: 'government ID',
      rejection_reason: 'ID expired',
    });
    expect(syncGateMock).toHaveBeenCalledWith('eng-1', expect.any(Date));
  });

  it('still reports success when the email fails', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain(docRow('pending_review')))
      .mockReturnValueOnce(queryChain([]));
    triggerAutomationMock.mockRejectedValue(new Error('smtp down'));
    const response = await POST(reviewRequest({ decision: 'reject', reason: 'Blurry' }), context);
    expect(response.status).toBe(200);
  });
});

describe('GET staff document list', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('refuses without clients:read', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const response = await GET(new NextRequest('http://localhost/x'), context);
    expect(response.status).toBe(403);
    expect(requireCapabilityMock).toHaveBeenCalledWith('clients:read');
  });
});
