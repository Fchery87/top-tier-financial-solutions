// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
const requireCapabilityMock = vi.hoisted(() => vi.fn());
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));

const identityRow = (o: Record<string, unknown>) => ({
  id: 'new-1', clientId: 'client-1', documentType: 'government_id', evidenceType: null, fileName: 'id.pdf',
  fileUrl: 'client-documents/client-1/government_id/id.pdf', fileSize: 9, uploadedByKind: 'client',
  reviewStatus: 'pending_review', notes: null, createdAt: new Date('2026-11-01T00:00:00.000Z'), ...o,
});

describe('GET /api/workspace/disputes/evidence', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1' });
  });

  it('lists the client documents (one table since the legacy table was retired) in the unchanged response shape', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'client-1', userId: 'user-1' }]))
      .mockReturnValueOnce(queryChain([
        identityRow({}),
        identityRow({ id: 'rejected-1', reviewStatus: 'rejected', fileUrl: 'k-rejected' }),
        identityRow({
          id: 'copy-1', documentType: 'other', evidenceType: 'correspondence', reviewStatus: 'accepted', fileName: 'old.pdf',
          fileUrl: 'client-documents/user-1/evidence/old.pdf', fileSize: 5, uploadedByKind: 'staff', notes: 'n',
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
        }),
      ]));
    const { GET } = await import('@/app/api/workspace/disputes/evidence/route');

    const response = await GET(new NextRequest('http://localhost/api/workspace/disputes/evidence?clientId=client-1'));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(requireCapabilityMock).toHaveBeenCalledWith('disputes:read');
    expect(dbMock.select).toHaveBeenCalledTimes(2);
    expect(body.total).toBe(2);
    expect(body.documents).toEqual([
      {
        id: 'new-1', file_name: 'id.pdf', file_type: 'id_document', file_url: 'client-documents/client-1/government_id/id.pdf',
        file_size: 9, uploaded_by: 'client', notes: null, created_at: '2026-11-01T00:00:00.000Z',
      },
      {
        id: 'copy-1', file_name: 'old.pdf', file_type: 'correspondence', file_url: 'client-documents/user-1/evidence/old.pdf',
        file_size: 5, uploaded_by: 'admin', notes: 'n', created_at: '2026-01-01T00:00:00.000Z',
      },
    ]);
  });

  it('filters by the dispute-evidence document type, including new uploads', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'client-1', userId: 'user-1' }]))
      .mockReturnValueOnce(queryChain([identityRow({}), identityRow({ id: 'other-1', documentType: 'other', evidenceType: 'correspondence' })]));
    const { GET } = await import('@/app/api/workspace/disputes/evidence/route');

    const response = await GET(new NextRequest('http://localhost/api/workspace/disputes/evidence?clientId=client-1&documentTypes=id_document'));
    const body = await response.json();

    expect(body.documents.map((doc: { id: string }) => doc.id)).toEqual(['new-1']);
  });

  it('returns 404 for an unknown client', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([]));
    const { GET } = await import('@/app/api/workspace/disputes/evidence/route');

    const response = await GET(new NextRequest('http://localhost/api/workspace/disputes/evidence?clientId=missing'));

    expect(response.status).toBe(404);
  });
});
