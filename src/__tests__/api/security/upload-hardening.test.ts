// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn() }));
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const r2Mock = vi.hoisted(() => ({
  uploadToR2: vi.fn(),
  getSignedDownloadUrl: vi.fn(),
  deleteFromR2: vi.fn(),
}));
const recordSensitiveReadMock = vi.hoisted(() => vi.fn());
const recordLetterProofMock = vi.hoisted(() => vi.fn());
const uploadClientDocumentMock = vi.hoisted(() => vi.fn());
const logServerEventMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/r2-storage', async (importOriginal) => ({
  attachmentDisposition: (await importOriginal<typeof import('@/lib/r2-storage')>()).attachmentDisposition,
  ...r2Mock,
}));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: recordSensitiveReadMock }));
vi.mock('@/lib/deletion-charge-store', () => ({ recordLetterProof: recordLetterProofMock }));
vi.mock('@/lib/client-documents/store', () => ({ uploadClientDocument: uploadClientDocumentMock, listClientDocuments: vi.fn() }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: logServerEventMock }));
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }));

const PDF = new TextEncoder().encode('%PDF-1.7\n%real pdf bytes');
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const HTML = new TextEncoder().encode('<!doctype html><script>alert(1)</script>');

function multipart(url: string, fields: Record<string, string>, file: { bytes: Uint8Array; type: string; name: string }) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  form.append('file', new File([Buffer.from(file.bytes)], file.name, { type: file.type }));
  return new NextRequest(url, { method: 'POST', body: form });
}

beforeEach(() => {
  vi.resetAllMocks();
  requireCapabilityMock.mockResolvedValue({ id: 'staff-1', email: 's@example.com', role: 'staff' });
  r2Mock.uploadToR2.mockResolvedValue({ key: 'message-attachments/0b7c6a1e-1111-4222-8333-944455556666.pdf', size: PDF.length, url: 'x' });
  r2Mock.getSignedDownloadUrl.mockResolvedValue('https://r2.example/signed');
  uploadClientDocumentMock.mockResolvedValue({ id: 'doc-1', reviewStatus: 'accepted', storageKey: 'client-documents/c1/x' });
  recordLetterProofMock.mockResolvedValue({ result: 'created', created: 1, needsReview: 0, skipped: [] });
  dbMock.select.mockImplementation(() => queryChain([{ id: 'row-1' }]));
  dbMock.insert.mockImplementation(() => queryChain(undefined));
});

describe('POST /api/workspace/messages/attachments', () => {
  const url = 'http://localhost/api/workspace/messages/attachments';

  it.each([
    ['text/html', HTML, 'page.html'],
    ['image/svg+xml', new TextEncoder().encode('<svg onload="x()"/>'), 'x.svg'],
    ['application/x-msdownload', new Uint8Array([0x4d, 0x5a]), 'x.exe'],
  ])('rejects the disallowed type %s with 400 and stores nothing', async (type, bytes, name) => {
    const { POST } = await import('@/app/api/workspace/messages/attachments/route');
    const response = await POST(multipart(url, { message_id: 'm1' }, { bytes, type, name }));
    expect(response.status).toBe(400);
    expect(r2Mock.uploadToR2).not.toHaveBeenCalled();
  });

  it('rejects a file whose bytes do not match its declared type', async () => {
    const { POST } = await import('@/app/api/workspace/messages/attachments/route');
    const response = await POST(multipart(url, { message_id: 'm1' }, { bytes: HTML, type: 'application/pdf', name: 'x.pdf' }));
    expect(response.status).toBe(400);
    expect(r2Mock.uploadToR2).not.toHaveBeenCalled();
  });

  it('stores a real PDF', async () => {
    const { POST } = await import('@/app/api/workspace/messages/attachments/route');
    const response = await POST(multipart(url, { message_id: 'm1' }, { bytes: PDF, type: 'application/pdf', name: 'letter.pdf' }));
    expect(response.status).toBe(201);
    expect(r2Mock.uploadToR2).toHaveBeenCalledWith(expect.any(Buffer), 'letter.pdf', 'application/pdf', 'message-attachments');
  });

  it.each([
    ['JSON body', 'application/json', JSON.stringify({ message_id: 'm1' })],
    ['plain text body', 'text/plain', 'not a form'],
  ])('returns 400 without error-logging or writing when the request is a %s instead of an upload form', async (_label, contentType, body) => {
    const { POST } = await import('@/app/api/workspace/messages/attachments/route');
    const response = await POST(new NextRequest(url, {
      method: 'POST',
      headers: { 'content-type': contentType },
      body,
    }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid upload form' });
    expect(dbMock.select).not.toHaveBeenCalled();
    expect(r2Mock.uploadToR2).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
    expect(logServerEventMock.mock.calls.filter(([entry]) => entry?.level === 'error')).toEqual([]);
  });

  it('returns 400 without error-logging or writing when the file field is plain text instead of a file', async () => {
    const form = new FormData();
    form.set('file', 'plain text instead of file');
    form.set('message_id', 'm1');

    const { POST } = await import('@/app/api/workspace/messages/attachments/route');
    const response = await POST(new NextRequest(url, { method: 'POST', body: form }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'No file provided' });
    expect(dbMock.select).not.toHaveBeenCalled();
    expect(r2Mock.uploadToR2).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
    expect(logServerEventMock.mock.calls.filter(([entry]) => entry?.level === 'error')).toEqual([]);
  });

  it('returns 400 without error-logging or writing for an empty file', async () => {
    const form = new FormData();
    form.set('file', new File([], 'empty.txt', { type: 'text/plain' }));
    form.set('message_id', 'm1');

    const { POST } = await import('@/app/api/workspace/messages/attachments/route');
    const response = await POST(new NextRequest(url, { method: 'POST', body: form }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'The file is empty' });
    expect(dbMock.select).not.toHaveBeenCalled();
    expect(r2Mock.uploadToR2).not.toHaveBeenCalled();
    expect(logServerEventMock.mock.calls.filter(([entry]) => entry?.level === 'error')).toEqual([]);
  });

  it('returns 401 before validating a non-form body when unauthorized', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { POST } = await import('@/app/api/workspace/messages/attachments/route');
    const response = await POST(new NextRequest(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }));

    expect(response.status).toBe(401);
    expect(dbMock.select).not.toHaveBeenCalled();
    expect(r2Mock.uploadToR2).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
    expect(logServerEventMock.mock.calls.filter(([entry]) => entry?.level === 'error')).toEqual([]);
  });
});

describe('GET /api/workspace/messages/attachments', () => {
  const get = () => new NextRequest('http://localhost/api/workspace/messages/attachments?id=att-1', {
    headers: { 'x-request-id': 'req-1' },
  });

  it('audits the read and returns a 60-second signed attachment URL with a safe content type', async () => {
    dbMock.select.mockImplementation(() => queryChain([{
      id: 'att-1', messageId: 'm1', fileName: 'notes.txt', fileUrl: 'message-attachments/k', fileSize: 10, fileType: 'text/plain',
    }]));
    const { GET } = await import('@/app/api/workspace/messages/attachments/route');
    const response = await GET(get());
    expect(response.status).toBe(200);
    expect(recordSensitiveReadMock).toHaveBeenCalledWith(dbMock, expect.objectContaining({
      kind: 'message_attachment', actorUserId: 'staff-1', attachmentId: 'att-1', requestId: 'req-1',
    }));
    expect(r2Mock.getSignedDownloadUrl).toHaveBeenCalledWith('message-attachments/k', 60, {
      downloadFileName: 'notes.txt',
      contentType: 'application/octet-stream',
    });
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  it('keeps an inline-safe type (PDF) but still serves it as an attachment', async () => {
    dbMock.select.mockImplementation(() => queryChain([{
      id: 'att-1', messageId: 'm1', fileName: 'a.pdf', fileUrl: 'message-attachments/k', fileSize: 10, fileType: 'application/pdf',
    }]));
    const { GET } = await import('@/app/api/workspace/messages/attachments/route');
    await GET(get());
    expect(r2Mock.getSignedDownloadUrl).toHaveBeenCalledWith('message-attachments/k', 60, {
      downloadFileName: 'a.pdf',
      contentType: 'application/pdf',
    });
  });

  it('fails closed with 500 and no URL when the audit write fails', async () => {
    dbMock.select.mockImplementation(() => queryChain([{
      id: 'att-1', messageId: 'm1', fileName: 'a.pdf', fileUrl: 'message-attachments/k', fileSize: 10, fileType: 'application/pdf',
    }]));
    recordSensitiveReadMock.mockRejectedValue(new Error('audit down'));
    const { GET } = await import('@/app/api/workspace/messages/attachments/route');
    const response = await GET(get());
    expect(response.status).toBe(500);
    expect(r2Mock.getSignedDownloadUrl).not.toHaveBeenCalled();
    expect(JSON.stringify(await response.json())).not.toContain('signed');
  });
});

describe('POST /api/workspace/clients/[id]/documents (staff upload)', () => {
  const context = { params: Promise.resolve({ id: 'c1' }) };
  const url = 'http://localhost/api/workspace/clients/c1/documents';

  it('rejects a file whose bytes do not match its declared image type', async () => {
    const { POST } = await import('@/app/api/workspace/clients/[id]/documents/route');
    const response = await POST(multipart(url, { document_type: 'government_id' }, { bytes: HTML, type: 'image/png', name: 'id.png' }), context);
    expect(response.status).toBe(400);
    expect(uploadClientDocumentMock).not.toHaveBeenCalled();
  });

  it('rejects SVG', async () => {
    const { POST } = await import('@/app/api/workspace/clients/[id]/documents/route');
    const response = await POST(multipart(url, { document_type: 'government_id' }, { bytes: new TextEncoder().encode('<svg/>'), type: 'image/svg+xml', name: 'id.svg' }), context);
    expect(response.status).toBe(400);
    expect(uploadClientDocumentMock).not.toHaveBeenCalled();
  });

  it('stores a real PNG', async () => {
    const { POST } = await import('@/app/api/workspace/clients/[id]/documents/route');
    const response = await POST(multipart(url, { document_type: 'government_id' }, { bytes: PNG, type: 'image/png', name: 'id.png' }), context);
    expect(response.status).toBe(201);
    expect(uploadClientDocumentMock).toHaveBeenCalledTimes(1);
  });
});

describe('POST /api/workspace/disputes/evidence/upload', () => {
  const url = 'http://localhost/api/workspace/disputes/evidence/upload';

  it('rejects text/html evidence even with HTML bytes', async () => {
    const { POST } = await import('@/app/api/workspace/disputes/evidence/upload/route');
    const response = await POST(multipart(url, { client_id: 'c1', file_type: 'correspondence' }, { bytes: HTML, type: 'text/html', name: 'x.html' }));
    expect(response.status).toBe(400);
    expect(uploadClientDocumentMock).not.toHaveBeenCalled();
  });

  it('rejects markup disguised as plain text', async () => {
    const { POST } = await import('@/app/api/workspace/disputes/evidence/upload/route');
    const response = await POST(multipart(url, { client_id: 'c1', file_type: 'correspondence' }, { bytes: HTML, type: 'text/plain', name: 'x.txt' }));
    expect(response.status).toBe(400);
    expect(uploadClientDocumentMock).not.toHaveBeenCalled();
  });

  it('rejects a PDF whose bytes are not a PDF', async () => {
    const { POST } = await import('@/app/api/workspace/disputes/evidence/upload/route');
    const response = await POST(multipart(url, { client_id: 'c1', file_type: 'correspondence' }, { bytes: PNG, type: 'application/pdf', name: 'x.pdf' }));
    expect(response.status).toBe(400);
    expect(uploadClientDocumentMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/workspace/clients/[id]/deletion-charges/letter', () => {
  const context = { params: Promise.resolve({ id: 'c1' }) };
  const url = 'http://localhost/api/workspace/clients/c1/deletion-charges/letter';
  const fields = { engagementId: 'e1', items: JSON.stringify([{ disputeId: 'd1' }]) };

  it('rejects a bureau letter whose bytes do not match its declared type', async () => {
    const { POST } = await import('@/app/api/workspace/clients/[id]/deletion-charges/letter/route');
    const response = await POST(multipart(url, fields, { bytes: HTML, type: 'application/pdf', name: 'letter.pdf' }), context);
    expect(response.status).toBe(400);
    expect(recordLetterProofMock).not.toHaveBeenCalled();
  });

  it('accepts a real PDF', async () => {
    const { POST } = await import('@/app/api/workspace/clients/[id]/deletion-charges/letter/route');
    const response = await POST(multipart(url, fields, { bytes: PDF, type: 'application/pdf', name: 'letter.pdf' }), context);
    expect(response.status).toBe(201);
    expect(recordLetterProofMock).toHaveBeenCalledTimes(1);
  });
});
