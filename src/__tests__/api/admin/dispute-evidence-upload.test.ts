// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const dbMock = vi.hoisted(() => ({
  select: vi.fn(),
  insert: vi.fn(),
}));
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const uploadToR2Mock = vi.hoisted(() => vi.fn());
const uploadLimiterLimitMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/r2-storage', () => ({ uploadToR2: uploadToR2Mock }));
vi.mock('@/lib/rate-limit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/rate-limit')>()),
  uploadLimiter: { limit: uploadLimiterLimitMock },
}));

describe('POST /api/workspace/disputes/evidence/upload', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue({ id: 'admin-1' });
    uploadToR2Mock.mockResolvedValue({
      key: 'client-documents/client-1/correspondence/1-response.pdf',
      size: 42,
    });
    uploadLimiterLimitMock.mockResolvedValue({
      success: true,
      limit: 5,
      remaining: 4,
      reset: 1_800_000_000,
    });
  });

  it('rate-limits staff evidence uploads before capability and storage work', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { POST } = await import('@/app/api/workspace/disputes/evidence/upload/route');

    const response = await POST(new NextRequest('http://localhost/api/workspace/disputes/evidence/upload', {
      method: 'POST',
      headers: { 'x-forwarded-for': '203.0.113.18' },
    }));

    expect(response.status).toBe(403);
    expect(uploadLimiterLimitMock).toHaveBeenCalledWith('ip:203.0.113.18');
    expect(uploadToR2Mock).not.toHaveBeenCalled();
  });

  function uploadRequest(fileType: string) {
    const boundary = 'evidence-upload-test-boundary';
    const body = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="client_id"',
      '',
      'client-1',
      `--${boundary}`,
      'Content-Disposition: form-data; name="file_type"',
      '',
      fileType,
      `--${boundary}`,
      'Content-Disposition: form-data; name="file"; filename="response.pdf"',
      'Content-Type: application/pdf',
      '',
      '%PDF-1.7 response',
      `--${boundary}--`,
      '',
    ].join('\r\n');
    return new NextRequest('http://localhost/api/workspace/disputes/evidence/upload', {
      method: 'POST',
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
      body,
    });
  }

  it.each([
    ['id_document', 'government_id', 'id_document'],
    ['proof_of_address', 'proof_of_address', null],
    ['police_report', 'other', 'police_report'],
  ])('stores a %s upload in the one documents table as accepted %s', async (fileType, documentType, evidenceType) => {
    const { POST } = await import('@/app/api/workspace/disputes/evidence/upload/route');
    dbMock.select.mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'client-1' }]) }),
      }),
    });
    const values = vi.fn().mockResolvedValue(undefined);
    dbMock.insert.mockReturnValue({ values });

    const response = await POST(uploadRequest(fileType));

    expect(response.status).toBe(201);
    expect(values).toHaveBeenCalledWith(expect.objectContaining({
      clientId: 'client-1',
      documentType,
      evidenceType,
      uploadedByKind: 'staff',
      uploadedById: 'admin-1',
      reviewStatus: 'accepted',
      reviewedById: 'admin-1',
      reviewedAt: expect.any(Date),
    }));
    await expect(response.json()).resolves.toMatchObject({ file_type: fileType, uploaded_by: 'admin' });
  });

  it('stores staff-uploaded evidence as a controlled client document', async () => {
    const { POST } = await import('@/app/api/workspace/disputes/evidence/upload/route');
    dbMock.select.mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'client-1' }]) }),
      }),
    });
    dbMock.insert.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });

    const boundary = 'evidence-upload-test-boundary';
    const body = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="client_id"',
      '',
      'client-1',
      `--${boundary}`,
      'Content-Disposition: form-data; name="file_type"',
      '',
      'correspondence',
      `--${boundary}`,
      'Content-Disposition: form-data; name="file"; filename="response.pdf"',
      'Content-Type: application/pdf',
      '',
      '%PDF-1.7 response',
      `--${boundary}--`,
      '',
    ].join('\r\n');

    const request = new NextRequest('http://localhost/api/workspace/disputes/evidence/upload', {
      method: 'POST',
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
      body,
    });
    const response = await POST(request);

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toMatchObject({
      client_id: 'client-1',
      file_url: 'client-documents/client-1/correspondence/1-response.pdf',
      uploaded_by: 'admin',
    });
    expect(requireCapabilityMock).toHaveBeenCalledWith('disputes:write');
    expect(uploadToR2Mock).toHaveBeenCalledWith(
      expect.any(Buffer),
      'response.pdf',
      'application/pdf',
      'client-documents/client-1/correspondence',
    );
  });
});
