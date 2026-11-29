import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));

import {
  listEvidenceDocuments,
  loadEvidenceDocuments,
  mergeEvidenceDocuments,
  toEvidenceFileType,
} from '@/lib/client-documents/evidence';

const owner = { id: 'client-1', userId: 'user-1' };
const t = (day: number) => new Date(`2026-11-${String(day).padStart(2, '0')}T00:00:00.000Z`);

function identity(o: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'idoc-1', clientId: 'client-1', documentType: 'government_id', evidenceType: null, fileName: 'id.pdf',
    fileUrl: 'client-documents/client-1/government_id/id.pdf', fileSize: 10, uploadedByKind: 'client',
    reviewStatus: 'pending_review', notes: null, createdAt: t(20), ...o,
  };
}
function legacy(o: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'ldoc-1', userId: 'user-1', fileName: 'old.pdf', fileType: 'correspondence',
    fileUrl: 'client-documents/user-1/evidence/old.pdf', fileSize: 5, uploadedBy: 'client', notes: 'n', createdAt: t(10), ...o,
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

describe('mergeEvidenceDocuments', () => {
  it('lists new uploads and legacy documents together, newest first', () => {
    const merged = mergeEvidenceDocuments([identity({ reviewStatus: 'accepted' })], [legacy()], owner);

    expect(merged.map((doc) => doc.id)).toEqual(['idoc-1', 'ldoc-1']);
    expect(merged[0]).toEqual({
      id: 'idoc-1', fileName: 'id.pdf', fileType: 'id_document', fileUrl: 'client-documents/client-1/government_id/id.pdf',
      fileSize: 10, uploadedBy: 'client', notes: null, createdAt: t(20),
    });
    expect(merged[1]).toMatchObject({ id: 'ldoc-1', fileType: 'correspondence', uploadedBy: 'client', notes: 'n' });
  });

  it('includes pending uploads and never rejected ones', () => {
    const merged = mergeEvidenceDocuments([
      identity({ id: 'pending', reviewStatus: 'pending_review', fileUrl: 'k1' }),
      identity({ id: 'rejected', reviewStatus: 'rejected', fileUrl: 'k2' }),
    ], [], owner);

    expect(merged.map((doc) => doc.id)).toEqual(['pending']);
  });

  it('shows a migrated copy once, under its legacy id', () => {
    const merged = mergeEvidenceDocuments(
      [identity({ id: 'copy', reviewStatus: 'accepted', fileUrl: legacy().fileUrl })],
      [legacy()],
      owner,
    );

    expect(merged.map((doc) => doc.id)).toEqual(['ldoc-1']);
  });

  it('hides a legacy document whose migrated copy was rejected', () => {
    const merged = mergeEvidenceDocuments(
      [identity({ id: 'copy', reviewStatus: 'rejected', fileUrl: legacy().fileUrl })],
      [legacy()],
      owner,
    );

    expect(merged).toEqual([]);
  });

  it('drops rows that do not belong to the client', () => {
    const merged = mergeEvidenceDocuments(
      [identity({ clientId: 'client-2', reviewStatus: 'accepted' })],
      [legacy({ userId: 'user-2' })],
      owner,
    );
    expect(merged).toEqual([]);
    expect(mergeEvidenceDocuments([], [legacy()], { id: 'client-1', userId: null })).toEqual([]);
  });

  it('maps an admin legacy upload and a staff upload to admin', () => {
    const merged = mergeEvidenceDocuments(
      [identity({ uploadedByKind: 'staff', reviewStatus: 'accepted', fileUrl: 'k3' })],
      [legacy({ uploadedBy: 'admin' })],
      owner,
    );
    expect(merged.map((doc) => doc.uploadedBy)).toEqual(['admin', 'admin']);
  });
});

describe('listEvidenceDocuments', () => {
  beforeEach(() => vi.resetAllMocks());

  it('reads both tables for the client', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([legacy()]))
      .mockReturnValueOnce(queryChain([identity()]));

    const documents = await listEvidenceDocuments(owner);

    expect(documents.map((doc) => doc.id)).toEqual(['idoc-1', 'ldoc-1']);
    expect(dbMock.select).toHaveBeenCalledTimes(2);
  });

  it('skips the legacy table when the client has no portal user', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([identity()]));

    const documents = await listEvidenceDocuments({ id: 'client-1', userId: null });

    expect(documents.map((doc) => doc.id)).toEqual(['idoc-1']);
    expect(dbMock.select).toHaveBeenCalledTimes(1);
  });
});

describe('loadEvidenceDocuments', () => {
  beforeEach(() => vi.resetAllMocks());

  it('returns only the requested, owned, non-rejected documents from either table', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([legacy(), legacy({ id: 'ldoc-2', fileUrl: 'k-legacy-2' })]))
      .mockReturnValueOnce(queryChain([
        identity({ id: 'idoc-1' }),
        identity({ id: 'copy-of-2', reviewStatus: 'rejected', fileUrl: 'k-legacy-2' }),
      ]));

    const documents = await loadEvidenceDocuments(owner, ['ldoc-1', 'ldoc-2', 'idoc-1', 'missing']);

    expect(documents.map((doc) => doc.id).sort()).toEqual(['idoc-1', 'ldoc-1']);
  });

  it('reads nothing for an empty id list', async () => {
    expect(await loadEvidenceDocuments(owner, [])).toEqual([]);
    expect(dbMock.select).not.toHaveBeenCalled();
  });
});
