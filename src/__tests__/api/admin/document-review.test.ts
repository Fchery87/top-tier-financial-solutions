// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), update: vi.fn(), insert: vi.fn(), transaction: vi.fn() }));
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const triggerAutomationMock = vi.hoisted(() => vi.fn());
const syncGateMock = vi.hoisted(() => vi.fn());
const activityMock = vi.hoisted(() => vi.fn());
const listDocumentsMock = vi.hoisted(() => vi.fn());
const staffUploadMock = vi.hoisted(() => vi.fn());
const requestHooksMock = vi.hoisted(() => ({ onDocumentAccepted: vi.fn(), onDocumentRejected: vi.fn() }));

vi.mock('drizzle-orm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('drizzle-orm')>()),
  and: (...conditions: unknown[]) => ({ op: 'and', conditions }),
  eq: (column: { name?: string }, value: unknown) => ({ op: 'eq', column: column?.name, value }),
}));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/client-documents/store', () => ({ listClientDocuments: listDocumentsMock }));
vi.mock('@/lib/client-documents/staff-upload', () => ({ handleStaffDocumentUpload: staffUploadMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/email-service', () => ({ triggerAutomation: triggerAutomationMock }));
vi.mock('@/lib/compliance-gate-sync', () => ({ syncComplianceGate: syncGateMock }));
vi.mock('@/lib/admin-activity', () => ({ recordAdminActivity: activityMock }));
vi.mock('@/lib/r2-storage', () => ({ uploadToR2: vi.fn(), deleteFromR2: vi.fn() }));
vi.mock('@/lib/client-requests/hooks', () => requestHooksMock);

import { POST } from '@/app/api/workspace/clients/[id]/documents/[documentId]/review/route';
import { GET, POST as UPLOAD } from '@/app/api/workspace/clients/[id]/documents/route';

const context = { params: Promise.resolve({ id: 'client-1', documentId: 'doc-1' }) };

function reviewRequest(body: unknown) {
  return new NextRequest('http://localhost/api/workspace/clients/client-1/documents/doc-1/review', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

function docRow(reviewStatus: string) {
  return [{ id: 'doc-1', documentType: 'government_id', reviewStatus, uploadedByKind: 'client' }];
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
    const where = dbMock.select.mock.results[0].value.where.mock.calls[0][0];
    expect(where.conditions).toEqual(expect.arrayContaining([
      { op: 'eq', column: 'id', value: 'doc-1' },
      { op: 'eq', column: 'client_id', value: 'client-1' },
    ]));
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
    expect(triggerAutomationMock).not.toHaveBeenCalled();
    expect(requestHooksMock.onDocumentAccepted).not.toHaveBeenCalled();
    const where = dbMock.update.mock.results[0].value.where.mock.calls[0][0];
    expect(where.conditions).toEqual(expect.arrayContaining([
      { op: 'eq', column: 'client_id', value: 'client-1' },
      { op: 'eq', column: 'review_status', value: 'pending_review' },
    ]));
  });

  it('still reopens the request when the gate resync fails', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain(docRow('pending_review')))
      .mockReturnValueOnce(queryChain([{ id: 'eng-1' }]));
    syncGateMock.mockRejectedValue(new Error('gate down'));
    const response = await POST(reviewRequest({ decision: 'reject', reason: 'Blurry' }), context);
    expect(response.status).toBe(200);
    expect(requestHooksMock.onDocumentRejected).toHaveBeenCalledWith('client-1', 'eng-1', 'government_id', expect.any(Date));
  });

  it('returns 200 when the gate resync fails', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain(docRow('pending_review')))
      .mockReturnValueOnce(queryChain([{ id: 'eng-1' }]));
    syncGateMock.mockRejectedValue(new Error('gate down'));
    const response = await POST(reviewRequest({ decision: 'accept' }), context);
    expect(response.status).toBe(200);
  });

  it('passes the staff reason through to the email variables untouched', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain(docRow('pending_review')))
      .mockReturnValueOnce(queryChain([]));
    await POST(reviewRequest({ decision: 'reject', reason: '<a href="x">$&</a>' }), context);
    expect(triggerAutomationMock).toHaveBeenCalledWith('document_rejected', 'client-1', expect.objectContaining({
      rejection_reason: '<a href="x">$&</a>',
    }));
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
    expect(requestHooksMock.onDocumentAccepted).toHaveBeenCalledWith('client-1', 'government_id', expect.any(Date), 'client', 'doc-1');
    expect(requestHooksMock.onDocumentRejected).not.toHaveBeenCalled();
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
    // Reopens the request on the engagement the gate resync loaded.
    expect(requestHooksMock.onDocumentRejected).toHaveBeenCalledWith('client-1', 'eng-1', 'government_id', expect.any(Date));
    expect(requestHooksMock.onDocumentAccepted).not.toHaveBeenCalled();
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
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1' });
  });

  it('lists documents without any storage key', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'client-1' }]));
    listDocumentsMock.mockResolvedValue([{
      id: 'doc-1', documentType: 'government_id', fileName: 'id.pdf', mimeType: 'application/pdf', fileSize: 10,
      uploadedByKind: 'client', reviewStatus: 'pending_review', rejectionReason: null,
      createdAt: new Date('2026-11-28T10:00:00Z'), reviewedAt: null, storageKey: 'client-documents/secret', fileUrl: 'client-documents/secret',
    }]);
    const response = await GET(new NextRequest('http://localhost/x'), context);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain('client-documents/secret');
    expect(text).not.toContain('file_url');
    expect(JSON.parse(text).items[0]).toMatchObject({ id: 'doc-1', review_status: 'pending_review' });
  });

  it('returns 404 for an unknown client', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([]));
    const response = await GET(new NextRequest('http://localhost/x'), context);
    expect(response.status).toBe(404);
  });

  it('refuses without clients:read', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const response = await GET(new NextRequest('http://localhost/x'), context);
    expect(response.status).toBe(403);
    expect(requireCapabilityMock).toHaveBeenCalledWith('clients:read');
  });
});

describe('POST staff upload', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('refuses without clients:write', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const response = await UPLOAD(new NextRequest('http://localhost/x', { method: 'POST' }), context);
    expect(response.status).toBe(403);
    expect(requireCapabilityMock).toHaveBeenCalledWith('clients:write');
    expect(staffUploadMock).not.toHaveBeenCalled();
  });

  it('delegates to the shared handler with the client from the URL', async () => {
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1' });
    staffUploadMock.mockResolvedValue(new Response(null, { status: 201 }));
    const request = new NextRequest('http://localhost/x', { method: 'POST' });
    const response = await UPLOAD(request, context);
    expect(response.status).toBe(201);
    expect(staffUploadMock).toHaveBeenCalledWith(request, { id: 'staff-1' }, 'client-1');
  });
});
