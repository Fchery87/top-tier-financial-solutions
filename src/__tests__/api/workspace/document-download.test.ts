import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const findKeyMock = vi.hoisted(() => vi.fn());
const signMock = vi.hoisted(() => vi.fn());
const auditMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: {} }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/client-documents/store', () => ({ findClientDocumentStorageKey: findKeyMock }));
vi.mock('@/lib/r2-storage', () => ({ getSignedDownloadUrl: signMock }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: auditMock }));

import { GET } from '@/app/api/workspace/clients/[id]/documents/[documentId]/download/route';

const call = (id = 'c1', documentId = 'd1') =>
  GET(new NextRequest(`http://localhost/api/workspace/clients/${id}/documents/${documentId}/download`, { headers: { 'x-request-id': 'req-1' } }), {
    params: Promise.resolve({ id, documentId }),
  });

beforeEach(() => {
  vi.resetAllMocks();
  requireCapabilityMock.mockResolvedValue({ id: 'staff-1' });
  findKeyMock.mockResolvedValue('client-documents/c1/government_id/key.pdf');
  signMock.mockResolvedValue('https://signed.example/file?sig=1');
  auditMock.mockResolvedValue(undefined);
});

describe('GET document download', () => {
  it('refuses without clients:read', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    expect((await call()).status).toBe(403);
    expect(signMock).not.toHaveBeenCalled();
  });

  it('returns 404 when the document is not this client\'s (IDOR guard) and signs nothing', async () => {
    findKeyMock.mockResolvedValue(null);
    expect((await call('c1', 'someone-elses')).status).toBe(404);
    expect(findKeyMock).toHaveBeenCalledWith('c1', 'someone-elses');
    expect(signMock).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
  });

  it('records a sensitive read and redirects to a short-lived signed URL', async () => {
    const response = await call();
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('https://signed.example/file?sig=1');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(signMock).toHaveBeenCalledWith('client-documents/c1/government_id/key.pdf', 60);
    expect(auditMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      kind: 'client_document', actorUserId: 'staff-1', documentId: 'd1', requestId: 'req-1',
    }));
  });
});
