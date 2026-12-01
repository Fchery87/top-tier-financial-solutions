import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const findKeyMock = vi.hoisted(() => vi.fn());
const signMock = vi.hoisted(() => vi.fn());
const auditMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: {} }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/client-documents/store', () => ({ findClientDocumentForDownload: findKeyMock }));
vi.mock('@/lib/r2-storage', () => ({ getSignedDownloadUrl: signMock }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: auditMock }));

import { GET } from '@/app/api/workspace/clients/[id]/documents/[documentId]/download/route';

const pdfAttachment = { downloadFileName: 'My "ID".pdf', contentType: 'application/pdf' };

const call = (id = 'c1', documentId = 'd1', query = '') =>
  GET(new NextRequest(`http://localhost/api/workspace/clients/${id}/documents/${documentId}/download${query}`, { headers: { 'x-request-id': 'req-1' } }), {
    params: Promise.resolve({ id, documentId }),
  });

beforeEach(() => {
  vi.resetAllMocks();
  requireCapabilityMock.mockResolvedValue({ id: 'staff-1' });
  findKeyMock.mockResolvedValue({ key: 'client-documents/c1/government_id/key.pdf', fileName: 'My "ID".pdf', mimeType: 'application/pdf' });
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
    expect(signMock).toHaveBeenCalledWith('client-documents/c1/government_id/key.pdf', 60, { contentType: 'application/pdf' });
    expect(auditMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      kind: 'client_document', actorUserId: 'staff-1', clientId: 'c1', documentId: 'd1', requestId: 'req-1',
    }));
  });

  it('asks for an attachment disposition with the file name when requested', async () => {
    await call('c1', 'd1', '?disposition=attachment');
    expect(signMock).toHaveBeenCalledWith('client-documents/c1/government_id/key.pdf', 60, pdfAttachment);
  });

  it.each(['image/jpeg', 'image/png'])('opens a %s inline under its stored type', async (mimeType) => {
    findKeyMock.mockResolvedValue({ key: 'client-documents/c1/government_id/key', fileName: 'id', mimeType });
    await call();
    expect(signMock).toHaveBeenCalledWith('client-documents/c1/government_id/key', 60, { contentType: mimeType });
  });

  it.each(['text/html', 'image/svg+xml', 'text/plain', 'application/msword', null])(
    'never opens a %s file inline: View downloads it as a neutral attachment',
    async (mimeType) => {
      findKeyMock.mockResolvedValue({ key: 'client-documents/c1/other/page.html', fileName: 'page.html', mimeType });
      await call();
      expect(signMock).toHaveBeenCalledWith('client-documents/c1/other/page.html', 60, {
        downloadFileName: 'page.html', contentType: 'application/octet-stream',
      });
      await call('c1', 'd1', '?disposition=attachment');
      expect(signMock).toHaveBeenLastCalledWith('client-documents/c1/other/page.html', 60, {
        downloadFileName: 'page.html', contentType: 'application/octet-stream',
      });
    },
  );

  it('returns 404 without auditing when the stored value is not one of our storage keys', async () => {
    findKeyMock.mockResolvedValue({ key: 'https://old.example/file.pdf', fileName: 'a.pdf' });
    expect((await call()).status).toBe(404);
    expect(auditMock).not.toHaveBeenCalled();
    expect(signMock).not.toHaveBeenCalled();
  });

  it('returns 500 when signing fails', async () => {
    signMock.mockRejectedValue(new Error('r2 down'));
    expect((await call()).status).toBe(500);
  });
});
