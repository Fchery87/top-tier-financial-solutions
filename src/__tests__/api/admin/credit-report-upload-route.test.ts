// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const uploadLimiterLimitMock = vi.hoisted(() => vi.fn());
const uploadToR2Mock = vi.hoisted(() => vi.fn());
const clientLookupMock = vi.hoisted(() => vi.fn());
const valuesMock = vi.hoisted(() => vi.fn());
const insertMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: clientLookupMock }) }) }),
    insert: insertMock,
  },
}));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/r2-storage', () => ({ uploadToR2: uploadToR2Mock }));
vi.mock('@/lib/rate-limit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/rate-limit')>()),
  uploadLimiter: { limit: uploadLimiterLimitMock },
}));

function upload(fields: { file?: File | null; client_id?: string; bureau?: string; report_date?: string }) {
  const form = new FormData();
  if (fields.file) form.set('file', fields.file);
  if (fields.client_id !== undefined) form.set('client_id', fields.client_id);
  if (fields.bureau !== undefined) form.set('bureau', fields.bureau);
  if (fields.report_date !== undefined) form.set('report_date', fields.report_date);
  return new NextRequest('http://localhost/api/workspace/credit-reports/upload', { method: 'POST', body: form });
}

const pdf = (size = 10, type = 'application/pdf', name = 'r.pdf') =>
  new File([new Uint8Array(size)], name, { type });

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
    }));
  });

  it('defaults an empty bureau to combined and a missing date to null', async () => {
    const response = await post(upload({ file: pdf(), client_id: 'c1', bureau: '', report_date: '' }));
    expect(response.status).toBe(201);
    expect((await response.json()).bureau).toBe('combined');
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({ bureau: 'combined', reportDate: null }));
  });

  it('passes an invalid report date through as an Invalid Date, as before', async () => {
    const response = await post(upload({ file: pdf(), client_id: 'c1', report_date: 'not-a-date' }));
    expect(response.status).toBe(201);
    const values = valuesMock.mock.calls[0][0];
    expect(values.reportDate).toBeInstanceOf(Date);
    expect(Number.isNaN(values.reportDate.getTime())).toBe(true);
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
