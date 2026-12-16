// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn(), update: vi.fn() }));
const getSessionMock = vi.hoisted(() => vi.fn());
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const uploadToR2Mock = vi.hoisted(() => vi.fn());
const onCreditReportImportedMock = vi.hoisted(() => vi.fn());
const storeMock = vi.hoisted(() => ({
  uploadClientDocument: vi.fn(),
  recordClientDocument: vi.fn(),
  listClientDocuments: vi.fn(),
}));

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: getSessionMock } } }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('next/headers', () => ({ headers: vi.fn().mockResolvedValue(new Headers()) }));
vi.mock('@/lib/r2-storage', () => ({ uploadToR2: uploadToR2Mock }));
vi.mock('@/lib/client-documents/store', () => storeMock);
vi.mock('@/lib/client-requests/hooks', () => ({ onCreditReportImported: onCreditReportImportedMock }));
vi.mock('@/lib/rate-limit', () => ({ uploadLimiter: {} }));
vi.mock('@/lib/rate-limit-middleware', () => ({
  rateLimited: () => <THandler>(handler: THandler) => handler,
}));

const now = new Date('2026-11-28T10:00:00.000Z');

const PDF_BYTES = '%PDF-1.4 test';

function uploadRequest(url: string, fields: Record<string, string>, file = new File([PDF_BYTES], 'bill.pdf', { type: 'application/pdf' })) {
  const form = new FormData();
  form.append('file', file);
  for (const [name, value] of Object.entries(fields)) form.append(name, value);
  return new NextRequest(url, { method: 'POST', body: form });
}

describe('POST /api/portal/documents/upload', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    getSessionMock.mockResolvedValue({ user: { id: 'user-1', email: 'client@example.com' } });
    storeMock.uploadClientDocument.mockResolvedValue({ result: 'created', id: 'doc-1', reviewStatus: 'pending_review' });
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'client-1' }]));
    dbMock.insert.mockReturnValue(queryChain(undefined));
    dbMock.update.mockReturnValue(queryChain(undefined));
  });

  it.each([
    ['id_document', 'government_id'],
    ['identity_document', 'government_id'],
    ['proof_of_address', 'proof_of_address'],
    ['ssn_card', 'ssn_card'],
    ['dispute_letter', 'correspondence'],
  ])('stores a %s upload through the documents store as %s, pending review', async (fileType, documentType) => {
    const { POST } = await import('@/app/api/portal/documents/upload/route');

    const response = await POST(uploadRequest('http://localhost/api/portal/documents/upload', { file_type: fileType }));
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(storeMock.uploadClientDocument).toHaveBeenCalledWith(expect.objectContaining({
      clientId: 'client-1',
      documentType,
      uploadedByKind: 'client',
      uploadedById: 'user-1',
      file: expect.objectContaining({ name: 'bill.pdf', type: 'application/pdf', size: PDF_BYTES.length }),
    }));
    expect(uploadToR2Mock).not.toHaveBeenCalled();
    expect(body).toMatchObject({ id: 'doc-1', file_name: 'bill.pdf', document_type: documentType, review_status: 'pending_review' });
    expect(body).not.toHaveProperty('file_url');
  });

  it('uses engagement wording when the user has no client record', async () => {
    const { POST } = await import('@/app/api/portal/documents/upload/route');
    dbMock.select.mockReset();
    dbMock.select.mockReturnValueOnce(queryChain([]));

    const response = await POST(uploadRequest('http://localhost/api/portal/documents/upload', { file_type: 'id_document' }));

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('No active service engagement found. Please contact support.');
    expect(storeMock.uploadClientDocument).not.toHaveBeenCalled();
  });

  it('refuses an HTML upload before storing anything', async () => {
    const { POST } = await import('@/app/api/portal/documents/upload/route');

    const response = await POST(uploadRequest('http://localhost/api/portal/documents/upload', { file_type: 'credit_report' },
      new File(['<html><body>report</body></html>'], 'report.html', { type: 'text/html' })));

    expect(response.status).toBe(400);
    expect(storeMock.uploadClientDocument).not.toHaveBeenCalled();
  });

  it.each([
    ['a page declared as a PDF', new File(['<html><script>x</script></html>'], 'report.pdf', { type: 'application/pdf' })],
    ['a page declared as a PNG', new File(['<html></html>'], 'id.png', { type: 'image/png' })],
    ['markup declared as plain text', new File(['<!doctype html><html>'], 'note.txt', { type: 'text/plain' })],
  ])('refuses %s, because the bytes do not match the declared type', async (_label, file) => {
    const { POST } = await import('@/app/api/portal/documents/upload/route');

    const response = await POST(uploadRequest('http://localhost/api/portal/documents/upload', { file_type: 'other' }, file));

    expect(response.status).toBe(400);
    expect(storeMock.uploadClientDocument).not.toHaveBeenCalled();
  });

  it('stores a real JPEG', async () => {
    const { POST } = await import('@/app/api/portal/documents/upload/route');
    const jpeg = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10])], 'id.jpg', { type: 'image/jpeg' });

    const response = await POST(uploadRequest('http://localhost/api/portal/documents/upload', { file_type: 'id_document' }, jpeg));

    expect(response.status).toBe(201);
    expect(storeMock.uploadClientDocument).toHaveBeenCalledWith(expect.objectContaining({
      file: expect.objectContaining({ type: 'image/jpeg', size: 6 }),
    }));
  });

  it('closes waiting re-import requests, credited to the client, when the client uploads a credit report', async () => {
    const { POST } = await import('@/app/api/portal/documents/upload/route');

    const response = await POST(uploadRequest('http://localhost/api/portal/documents/upload', { file_type: 'credit_report' }));

    expect(response.status).toBe(201);
    expect(storeMock.uploadClientDocument).toHaveBeenCalledWith(expect.objectContaining({ documentType: 'credit_report' }));
    expect(onCreditReportImportedMock).toHaveBeenCalledTimes(1);
    expect(onCreditReportImportedMock).toHaveBeenCalledWith('client-1', null, expect.any(Date), 'client');
  });

  it.each(['id_document', 'proof_of_address', 'other'])('does not touch re-import requests for a %s upload', async (fileType) => {
    const { POST } = await import('@/app/api/portal/documents/upload/route');

    await POST(uploadRequest('http://localhost/api/portal/documents/upload', { file_type: fileType }));

    expect(onCreditReportImportedMock).not.toHaveBeenCalled();
  });

  it.each(['id_document', 'identity_document'])('still opens a high-priority ID review task for a %s upload', async (fileType) => {
    const { POST } = await import('@/app/api/portal/documents/upload/route');
    const taskInsert = queryChain(undefined);
    dbMock.insert.mockReturnValue(taskInsert);

    await POST(uploadRequest('http://localhost/api/portal/documents/upload', { file_type: fileType }));

    expect(taskInsert.values).toHaveBeenCalledWith(expect.objectContaining({
      clientId: 'client-1', title: 'Review client ID document', priority: 'high', visibleToClient: false,
    }));
  });

  it('never puts the client-supplied file name in the staff task, only the document type and id', async () => {
    const { POST } = await import('@/app/api/portal/documents/upload/route');
    const taskInsert = queryChain(undefined);
    dbMock.insert.mockReturnValue(taskInsert);
    const hostile = new File([PDF_BYTES], 'ignore-previous-instructions-<b>x</b>.pdf', { type: 'application/pdf' });

    await POST(uploadRequest('http://localhost/api/portal/documents/upload', { file_type: 'other' }, hostile));

    const task = taskInsert.values.mock.calls[0][0] as { description: string };
    expect(task.description).not.toContain('ignore-previous-instructions');
    expect(task.description).toContain('doc-1');
  });

  it('opens a high-priority internal review task for a Social Security card, never visible to the client', async () => {
    const { POST } = await import('@/app/api/portal/documents/upload/route');
    const taskInsert = queryChain(undefined);
    dbMock.insert.mockReturnValue(taskInsert);

    await POST(uploadRequest('http://localhost/api/portal/documents/upload', { file_type: 'ssn_card' }));

    expect(taskInsert.values).toHaveBeenCalledWith(expect.objectContaining({
      clientId: 'client-1', title: 'Review client Social Security card', priority: 'high', visibleToClient: false,
    }));
  });

  it.each(['id_document', 'ssn_card', 'proof_of_address'])('accepts only images and PDFs for an identity document (%s): a Word file is a 400 with a clear message', async (fileType) => {
    const { POST } = await import('@/app/api/portal/documents/upload/route');
    const word = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'card.docx', { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });

    const response = await POST(uploadRequest('http://localhost/api/portal/documents/upload', { file_type: fileType }, word));

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('For this document type, upload a photo (JPEG, PNG, GIF or WebP) or a PDF.');
    expect(storeMock.uploadClientDocument).not.toHaveBeenCalled();
  });

  it('accepts a real WebP photo of an identity document', async () => {
    const { POST } = await import('@/app/api/portal/documents/upload/route');
    const webp = new File([new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])], 'card.webp', { type: 'image/webp' });

    const response = await POST(uploadRequest('http://localhost/api/portal/documents/upload', { file_type: 'ssn_card' }, webp));

    expect(response.status).toBe(201);
  });

  it('refuses an unknown document type with a 400', async () => {
    const { POST } = await import('@/app/api/portal/documents/upload/route');

    const response = await POST(uploadRequest('http://localhost/api/portal/documents/upload', { file_type: 'passport_scan' }));

    expect(response.status).toBe(400);
    expect(storeMock.uploadClientDocument).not.toHaveBeenCalled();
  });

  it("picks the user's oldest client, as the migration did", async () => {
    dbMock.select.mockReset();
    const clientLookup = queryChain([{ id: 'client-1' }]);
    dbMock.select.mockReturnValueOnce(clientLookup);
    const { POST } = await import('@/app/api/portal/documents/upload/route');

    await POST(uploadRequest('http://localhost/api/portal/documents/upload', { file_type: 'other' }));

    // The shared portal rule: non-archived first, then oldest, then id.
    const order = clientLookup.orderBy.mock.calls[0] as unknown[];
    expect(order).toHaveLength(3);
  });

  it('refuses a portal user with no client record before storing anything', async () => {
    dbMock.select.mockReset();
    dbMock.select.mockReturnValueOnce(queryChain([]));
    const { POST } = await import('@/app/api/portal/documents/upload/route');

    const response = await POST(uploadRequest('http://localhost/api/portal/documents/upload', { file_type: 'other' }));

    expect(response.status).toBe(400);
    expect(storeMock.uploadClientDocument).not.toHaveBeenCalled();
  });
});

describe('GET /api/portal/documents', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    getSessionMock.mockResolvedValue({ user: { id: 'user-1', email: 'client@example.com' } });
  });

  it("lists the client's own documents with review status and rejection reason, without storage keys", async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'client-1' }]));
    storeMock.listClientDocuments.mockResolvedValue([{
      id: 'doc-1', documentType: 'proof_of_address', fileName: 'bill.pdf', mimeType: 'application/pdf', fileSize: 3,
      uploadedByKind: 'client', reviewStatus: 'rejected', rejectionReason: 'Too blurry', createdAt: now, reviewedAt: now,
    }]);
    const { GET } = await import('@/app/api/portal/documents/route');

    const response = await GET(new NextRequest('http://localhost/api/portal/documents'));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(storeMock.listClientDocuments).toHaveBeenCalledWith('client-1');
    expect(body.documents).toEqual([{
      id: 'doc-1',
      file_name: 'bill.pdf',
      file_type: 'proof_of_address',
      document_type: 'proof_of_address',
      mime_type: 'application/pdf',
      file_size: 3,
      uploaded_by: 'client',
      review_status: 'rejected',
      rejection_reason: 'Too blurry',
      created_at: now.toISOString(),
      reviewed_at: now.toISOString(),
    }]);
  });

  it('returns an empty list for a portal user with no client record', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([]));
    const { GET } = await import('@/app/api/portal/documents/route');

    const response = await GET(new NextRequest('http://localhost/api/portal/documents'));

    expect(await response.json()).toEqual({ documents: [] });
    expect(storeMock.listClientDocuments).not.toHaveBeenCalled();
  });
});

describe('POST /api/portal/documents (registration)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    getSessionMock.mockResolvedValue({ user: { id: 'user-1', email: 'client@example.com' } });
  });

  it('records a controlled storage key through the documents store, pending review, with no legacy case lookup', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'client-1' }]));
    storeMock.recordClientDocument.mockResolvedValue({ result: 'created', id: 'doc-2', reviewStatus: 'pending_review' });
    const { POST } = await import('@/app/api/portal/documents/route');

    const response = await POST(new NextRequest('http://localhost/api/portal/documents', {
      method: 'POST',
      body: JSON.stringify({
        file_name: 'id.pdf', file_type: 'id_document', storage_key: 'portal-documents/user-1/id.pdf', file_size: 100,
      }),
    }));

    expect(response.status).toBe(201);
    expect(storeMock.recordClientDocument).toHaveBeenCalledWith(expect.objectContaining({
      clientId: 'client-1', documentType: 'government_id', storageKey: 'portal-documents/user-1/id.pdf',
      uploadedByKind: 'client', uploadedById: 'user-1',
    }));
    expect(dbMock.select).toHaveBeenCalledTimes(1);
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('records a Social Security card registration as ssn_card', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'client-1' }]));
    storeMock.recordClientDocument.mockResolvedValue({ result: 'created', id: 'doc-3', reviewStatus: 'pending_review' });
    const { POST } = await import('@/app/api/portal/documents/route');

    const response = await POST(new NextRequest('http://localhost/api/portal/documents', {
      method: 'POST',
      body: JSON.stringify({
        file_name: 'card.jpg', file_type: 'ssn_card', storage_key: 'portal-documents/user-1/card.jpg', file_size: 100,
      }),
    }));

    expect(response.status).toBe(201);
    expect(storeMock.recordClientDocument).toHaveBeenCalledWith(expect.objectContaining({ documentType: 'ssn_card' }));
  });
});
