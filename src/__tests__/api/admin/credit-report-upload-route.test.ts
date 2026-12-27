// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const uploadLimiterLimitMock = vi.hoisted(() => vi.fn());
const uploadToR2Mock = vi.hoisted(() => vi.fn());
const clientLookupMock = vi.hoisted(() => vi.fn());
const valuesMock = vi.hoisted(() => vi.fn());
const insertMock = vi.hoisted(() => vi.fn());
const deleteFromR2Mock = vi.hoisted(() => vi.fn());
const duplicateMock = vi.hoisted(() => vi.fn());
const engagementMock = vi.hoisted(() => vi.fn());
const logServerEventMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: clientLookupMock }) }) }),
    insert: insertMock,
  },
}));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/r2-storage', () => ({ uploadToR2: uploadToR2Mock, deleteFromR2: deleteFromR2Mock }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: logServerEventMock }));
vi.mock('@/lib/credit-report-duplicates', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/credit-report-duplicates')>()),
  findLiveDuplicate: duplicateMock,
}));
vi.mock('@/lib/credit-report-engagement', () => ({ resolveActiveRestorationEngagement: engagementMock }));
vi.mock('@/lib/rate-limit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/rate-limit')>()),
  uploadLimiter: { limit: uploadLimiterLimitMock },
}));

function upload(fields: { file?: File | null; client_id?: string; bureau?: string; report_date?: string; is_annual_disclosure?: string }) {
  const form = new FormData();
  if (fields.file) form.set('file', fields.file);
  if (fields.client_id !== undefined) form.set('client_id', fields.client_id);
  if (fields.bureau !== undefined) form.set('bureau', fields.bureau);
  if (fields.report_date !== undefined) form.set('report_date', fields.report_date);
  if (fields.is_annual_disclosure !== undefined) form.set('is_annual_disclosure', fields.is_annual_disclosure);
  return new NextRequest('http://localhost/api/workspace/credit-reports/upload', { method: 'POST', body: form });
}

const pdf = (size = 10, type = 'application/pdf', name = 'r.pdf') => {
  const bytes = new Uint8Array(size);
  bytes.set(Buffer.from('%PDF-1.7\n').subarray(0, Math.min(size, 9)));
  return new File([bytes], name, { type });
};

async function post(request: NextRequest) {
  const { POST } = await import('@/app/api/workspace/credit-reports/upload/route');
  return POST(request);
}

describe('POST /api/workspace/credit-reports/upload', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    uploadLimiterLimitMock.mockResolvedValue({ success: true, limit: 5, remaining: 4, reset: 1_800_000_000 });
    requireCapabilityMock.mockResolvedValue({ id: 'admin-1' });
    clientLookupMock.mockResolvedValue([{ id: 'c1' }]);
    valuesMock.mockResolvedValue(undefined);
    insertMock.mockReturnValue({ values: valuesMock });
    uploadToR2Mock.mockResolvedValue({ key: 'credit-reports/c1/1-r.pdf', size: 10 });
    deleteFromR2Mock.mockResolvedValue(undefined);
    duplicateMock.mockResolvedValue(null);
    engagementMock.mockResolvedValue({ engagementId: null, activeCount: 0 });
  });

  it('returns 403 and stores nothing when the capability is denied', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const response = await post(upload({ file: pdf(), client_id: 'c1' }));
    expect(response.status).toBe(403);
    expect(uploadToR2Mock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('returns 400 when no file is provided', async () => {
    const response = await post(upload({ client_id: 'c1' }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'No file provided' });
  });

  it.each([
    ['JSON body', 'application/json', JSON.stringify({ client_id: 'c1' })],
    ['plain text body', 'text/plain', 'not a form'],
  ])('returns 400 without error-logging or writing when the request is a %s instead of an upload form', async (_label, contentType, body) => {
    const response = await post(new NextRequest('http://localhost/api/workspace/credit-reports/upload', {
      method: 'POST',
      headers: { 'content-type': contentType },
      body,
    }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid upload form' });
    expect(clientLookupMock).not.toHaveBeenCalled();
    expect(uploadToR2Mock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
    expect(logServerEventMock.mock.calls.filter(([entry]) => entry?.level === 'error')).toEqual([]);
  });

  it('returns 400 without error-logging or writing when the file field is plain text instead of a file', async () => {
    const form = new FormData();
    form.set('file', 'plain text instead of file');
    form.set('client_id', 'c1');

    const response = await post(new NextRequest('http://localhost/api/workspace/credit-reports/upload', {
      method: 'POST',
      body: form,
    }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'No file provided' });
    expect(clientLookupMock).not.toHaveBeenCalled();
    expect(uploadToR2Mock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
    expect(logServerEventMock.mock.calls.filter(([entry]) => entry?.level === 'error')).toEqual([]);
  });

  it('returns 400 without error-logging or writing for an empty file', async () => {
    const response = await post(upload({ file: new File([], 'empty.txt', { type: 'text/plain' }), client_id: 'c1' }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'The file is empty' });
    expect(clientLookupMock).not.toHaveBeenCalled();
    expect(uploadToR2Mock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
    expect(logServerEventMock.mock.calls.filter(([entry]) => entry?.level === 'error')).toEqual([]);
  });

  it.each([
    ['bureau', 'Bureau must be text'],
    ['report_date', 'Report date must be text'],
  ])('returns 400 and stores nothing when %s is a file instead of text', async (field, error) => {
    const form = new FormData();
    form.set('file', pdf());
    form.set('client_id', 'c1');
    form.set(field, new File(['x'], 'x.txt', { type: 'text/plain' }));

    const response = await post(new NextRequest('http://localhost/api/workspace/credit-reports/upload', { method: 'POST', body: form }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error });
    expect(uploadToR2Mock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
    expect(logServerEventMock.mock.calls.filter(([entry]) => entry?.level === 'error')).toEqual([]);
  });

  it('returns 403 before validating a non-form body when unauthorized', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const response = await post(new NextRequest('http://localhost/api/workspace/credit-reports/upload', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }));

    expect(response.status).toBe(403);
    expect(clientLookupMock).not.toHaveBeenCalled();
    expect(uploadToR2Mock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
    expect(logServerEventMock.mock.calls.filter(([entry]) => entry?.level === 'error')).toEqual([]);
  });

  it('returns 400 when the client id is missing', async () => {
    const response = await post(upload({ file: pdf() }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Client ID is required' });
  });

  it('returns 404 when the client does not exist', async () => {
    clientLookupMock.mockResolvedValue([]);
    const response = await post(upload({ file: pdf(), client_id: 'missing' }));
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Client not found' });
    expect(uploadToR2Mock).not.toHaveBeenCalled();
  });

  it('returns 400 for an invalid MIME type', async () => {
    const response = await post(upload({ file: pdf(10, 'image/png', 'r.png'), client_id: 'c1' }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid file type. Please upload PDF, HTML, or TXT.' });
    expect(uploadToR2Mock).not.toHaveBeenCalled();
  });

  it('returns 400 for an oversize file', async () => {
    const response = await post(upload({ file: pdf(10 * 1024 * 1024 + 1), client_id: 'c1' }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'File too large. Maximum size is 10MB.' });
    expect(uploadToR2Mock).not.toHaveBeenCalled();
  });

  it('returns 201 with the snake_case body on success', async () => {
    const response = await post(upload({ file: pdf(), client_id: 'c1', bureau: 'experian', report_date: '2026-11-01' }));
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body).toEqual({
      id: expect.any(String),
      file_name: 'r.pdf',
      file_type: 'pdf',
      file_size: 10,
      bureau: 'experian',
      parse_status: 'pending',
      is_annual_disclosure: false,
      uploaded_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
    });
    expect(uploadToR2Mock).toHaveBeenCalledWith(expect.any(Buffer), 'r.pdf', 'application/pdf', 'credit-reports/c1');
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({
      id: body.id,
      clientId: 'c1',
      fileUrl: 'credit-reports/c1/1-r.pdf',
      bureau: 'experian',
      reportDate: new Date('2026-11-01'),
      parseStatus: 'pending',
      isAnnualDisclosure: false,
    }));
  });

  it('stores the annual disclosure flag when the uploader marks it', async () => {
    const response = await post(upload({ file: pdf(), client_id: 'c1', is_annual_disclosure: 'true' }));
    expect(response.status).toBe(201);
    expect((await response.json()).is_annual_disclosure).toBe(true);
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({ isAnnualDisclosure: true }));
  });

  it('does not flag a Privacy Guard report that only carries the annualcreditreport.com legal line', async () => {
    const html = new File(['<html><body>PrivacyGuard Member Report. Get your Free Annual Credit Report at annualcreditreport.com</body></html>'], 'pg.html', { type: 'text/html' });
    const response = await post(upload({ file: html, client_id: 'c1' }));
    expect(response.status).toBe(201);
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({ isAnnualDisclosure: false }));
  });

  it('still honours the upload checkbox for a Privacy Guard report', async () => {
    const html = new File(['<html><body>PrivacyGuard Member Report. annualcreditreport.com</body></html>'], 'pg.html', { type: 'text/html' });
    await post(upload({ file: html, client_id: 'c1', is_annual_disclosure: 'true' }));
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({ isAnnualDisclosure: true }));
  });

  it('marks an AnnualCreditReport HTML upload as an annual disclosure from source detection', async () => {
    const html = new File(['<html><body>AnnualCreditReport.com Free Annual Credit Report</body></html>'], 'acr.html', { type: 'text/html' });
    const response = await post(upload({ file: html, client_id: 'c1' }));
    expect(response.status).toBe(201);
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({ sourceProvider: 'annualcreditreport', isAnnualDisclosure: true }));
  });

  it('defaults an empty bureau to combined and a missing date to null', async () => {
    const response = await post(upload({ file: pdf(), client_id: 'c1', bureau: '', report_date: '' }));
    expect(response.status).toBe(201);
    expect((await response.json()).bureau).toBe('combined');
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({ bureau: 'combined', reportDate: null }));
  });

  it('returns 400 for an invalid report date and stores nothing', async () => {
    const response = await post(upload({ file: pdf(), client_id: 'c1', report_date: 'not-a-date' }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid report date.' });
    expect(uploadToR2Mock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('accepts a Windows upload with an empty MIME type', async () => {
    const response = await post(upload({ file: pdf(10, '', 'r.pdf'), client_id: 'c1' }));
    expect(response.status).toBe(201);
  });

  it('returns 409 for a duplicate file and stores nothing', async () => {
    duplicateMock.mockResolvedValue({ id: 'existing' });
    const response = await post(upload({ file: pdf(), client_id: 'c1' }));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ code: 'DUPLICATE_REPORT', error: 'This file has already been uploaded for this client.' });
    expect(uploadToR2Mock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('returns 409 and deletes the stored file when a concurrent upload wins the insert', async () => {
    valuesMock.mockRejectedValue(Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'credit_reports_client_file_hash_live_key' }));
    const response = await post(upload({ file: pdf(), client_id: 'c1' }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'DUPLICATE_REPORT' });
    expect(deleteFromR2Mock).toHaveBeenCalledWith('credit-reports/c1/1-r.pdf');
  });

  it('stamps the single active restoration engagement and the file hash', async () => {
    engagementMock.mockResolvedValue({ engagementId: 'eng-1', activeCount: 1 });
    const response = await post(upload({ file: pdf(), client_id: 'c1' }));
    expect(response.status).toBe(201);
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({ serviceEngagementId: 'eng-1', fileHash: expect.stringMatching(/^[0-9a-f]{64}$/) }));
  });

  it('returns a generic 500 without raw error text on an unexpected failure', async () => {
    uploadToR2Mock.mockRejectedValue(new Error('secret bucket detail'));
    const response = await post(upload({ file: pdf(), client_id: 'c1' }));
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ error: 'Failed to upload credit report' });
    expect(text).not.toContain('secret bucket detail');
  });
});
