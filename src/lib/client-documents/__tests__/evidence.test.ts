import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));

import {
  listEvidenceDocuments,
  loadEvidenceDocuments,
  toEvidenceDocuments,
  toEvidenceFileType,
} from '@/lib/client-documents/evidence';

const owner = { id: 'client-1' };
const t = (day: number) => new Date(`2026-11-${String(day).padStart(2, '0')}T00:00:00.000Z`);

function identity(o: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'idoc-1', clientId: 'client-1', documentType: 'government_id', evidenceType: null, fileName: 'id.pdf',
    fileUrl: 'client-documents/client-1/government_id/id.pdf', fileSize: 10, uploadedByKind: 'client',
    reviewStatus: 'pending_review', notes: null, createdAt: t(20), ...o,
  };
}

describe('toEvidenceFileType', () => {
  it('speaks the dispute-evidence vocabulary', () => {
    expect(toEvidenceFileType('government_id', null)).toBe('id_document');
    expect(toEvidenceFileType('proof_of_address', null)).toBe('proof_of_address');
    expect(toEvidenceFileType('correspondence', null)).toBe('correspondence');
    expect(toEvidenceFileType('other', 'police_report')).toBe('police_report');
  });
});

describe('toEvidenceDocuments', () => {
  it('maps client documents to evidence, newest first', () => {
    const documents = toEvidenceDocuments([
      identity({ id: 'old', reviewStatus: 'accepted', createdAt: t(10), fileUrl: 'k-old' }),
      identity({ reviewStatus: 'accepted' }),
    ], owner);

    expect(documents.map((doc) => doc.id)).toEqual(['idoc-1', 'old']);
    expect(documents[0]).toEqual({
      id: 'idoc-1', fileName: 'id.pdf', fileType: 'id_document', fileUrl: 'client-documents/client-1/government_id/id.pdf',
      fileSize: 10, uploadedBy: 'client', notes: null, createdAt: t(20),
    });
  });

  it('includes pending uploads and never rejected ones', () => {
    const documents = toEvidenceDocuments([
      identity({ id: 'pending', reviewStatus: 'pending_review', fileUrl: 'k1' }),
      identity({ id: 'rejected', reviewStatus: 'rejected', fileUrl: 'k2' }),
    ], owner);

    expect(documents.map((doc) => doc.id)).toEqual(['pending']);
  });

  it('drops rows that do not belong to the client', () => {
    expect(toEvidenceDocuments([identity({ clientId: 'client-2', reviewStatus: 'accepted' })], owner)).toEqual([]);
  });

  it('maps a staff upload to admin', () => {
    expect(toEvidenceDocuments([identity({ uploadedByKind: 'staff' })], owner).map((doc) => doc.uploadedBy)).toEqual(['admin']);
  });
});

describe('listEvidenceDocuments', () => {
  beforeEach(() => vi.resetAllMocks());

  it('reads only client_identity_documents (the legacy client_documents table is retired)', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([identity()]));

    const documents = await listEvidenceDocuments(owner);

    expect(documents.map((doc) => doc.id)).toEqual(['idoc-1']);
    expect(dbMock.select).toHaveBeenCalledTimes(1);
  });
});

describe('loadEvidenceDocuments', () => {
  beforeEach(() => vi.resetAllMocks());

  it('returns only the requested, owned, non-rejected documents', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([
      identity({ id: 'idoc-1' }),
      identity({ id: 'idoc-rejected', reviewStatus: 'rejected', fileUrl: 'k-2' }),
      identity({ id: 'idoc-unrequested', fileUrl: 'k-3' }),
    ]));

    const documents = await loadEvidenceDocuments(owner, ['idoc-1', 'idoc-rejected', 'missing']);

    expect(documents.map((doc) => doc.id)).toEqual(['idoc-1']);
    expect(dbMock.select).toHaveBeenCalledTimes(1);
  });

  it('reads nothing for an empty id list', async () => {
    expect(await loadEvidenceDocuments(owner, [])).toEqual([]);
    expect(dbMock.select).not.toHaveBeenCalled();
  });
});
