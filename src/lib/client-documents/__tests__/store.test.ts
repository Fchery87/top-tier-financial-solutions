import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { decrypt, isCiphertextValue } from '@/lib/encryption';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn() }));
const uploadMock = vi.hoisted(() => vi.fn());
const deleteMock = vi.hoisted(() => vi.fn());
vi.mock('@/db/client', () => ({ db: dbMock }));
const hooksMock = vi.hoisted(() => ({ onDocumentUploaded: vi.fn(), onDocumentAccepted: vi.fn() }));
vi.mock('@/lib/r2-storage', () => ({ uploadToR2: uploadMock, deleteFromR2: deleteMock }));
vi.mock('@/lib/client-requests/hooks', () => hooksMock);

import {
  initialReviewStatus,
  listChecklistDocuments,
  listClientDocuments,
  recordClientDocument,
  uploadClientDocument,
} from '@/lib/client-documents/store';

const now = new Date('2026-11-28T10:00:00.000Z');
const file = { buffer: Buffer.from('pdf'), name: 'license.pdf', type: 'application/pdf', size: 3 };

describe('initialReviewStatus', () => {
  it('accepts staff uploads and holds client uploads for review', () => {
    expect(initialReviewStatus('staff')).toBe('accepted');
    expect(initialReviewStatus('client')).toBe('pending_review');
  });
});

describe('uploadClientDocument', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    uploadMock.mockResolvedValue({ key: 'client-documents/c1/government_id/1-license.pdf', url: 'https://r2/x', size: 3 });
  });

  it('stores a staff upload under the client and type folder as accepted', async () => {
    const ins = queryChain(undefined);
    dbMock.insert.mockReturnValue(ins);

    const result = await uploadClientDocument({
      clientId: 'c1', documentType: 'government_id', file, uploadedByKind: 'staff', uploadedById: 'staff-1', notes: 'front', now,
    });

    expect(result).toEqual({
      result: 'created', id: expect.any(String), reviewStatus: 'accepted', storageKey: 'client-documents/c1/government_id/1-license.pdf',
    });
    expect(uploadMock).toHaveBeenCalledWith(file.buffer, 'license.pdf', 'application/pdf', 'client-documents/c1/government_id');
    expect(ins.values).toHaveBeenCalledWith(expect.objectContaining({
      id: result.id,
      clientId: 'c1',
      documentType: 'government_id',
      fileName: 'license.pdf',
      fileUrl: 'client-documents/c1/government_id/1-license.pdf',
      fileSize: 3,
      mimeType: 'application/pdf',
      uploadedById: 'staff-1',
      uploadedByKind: 'staff',
      reviewStatus: 'accepted',
      reviewedById: 'staff-1',
      reviewedAt: now,
      clientRequestId: null,
      evidenceType: null,
      notes: expect.any(String),
      createdAt: now,
    }));
    const storedNotes = (ins.values.mock.calls[0][0] as { notes: string }).notes;
    expect(isCiphertextValue(storedNotes)).toBe(true);
    expect(storedNotes).not.toContain('front');
    expect(decrypt(storedNotes)).toBe('front');
    // A staff upload is accepted at once, so it also fulfils the matching request.
    expect(hooksMock.onDocumentUploaded).toHaveBeenCalledWith('c1', 'government_id', 'staff', now);
    expect(hooksMock.onDocumentAccepted).toHaveBeenCalledWith('c1', 'government_id', now, 'staff', result.id);
  });

  it('holds a client upload for review and links the request it answers', async () => {
    const ins = queryChain(undefined);
    dbMock.insert.mockReturnValue(ins);

    const result = await uploadClientDocument({
      clientId: 'c1', documentType: 'proof_of_address', file, uploadedByKind: 'client', uploadedById: 'user-1', clientRequestId: 'req-1', now,
    });

    expect(result.reviewStatus).toBe('pending_review');
    expect(ins.values).toHaveBeenCalledWith(expect.objectContaining({
      uploadedByKind: 'client', reviewStatus: 'pending_review', reviewedById: null, reviewedAt: null, clientRequestId: 'req-1', notes: null,
    }));
    expect(hooksMock.onDocumentUploaded).toHaveBeenCalledWith('c1', 'proof_of_address', 'client', now);
    expect(hooksMock.onDocumentAccepted).not.toHaveBeenCalled();
  });

  it('removes the stored object when the row cannot be written', async () => {
    const failing = queryChain(undefined);
    failing.values.mockImplementation(() => { throw new Error('db down'); });
    dbMock.insert.mockReturnValue(failing);
    deleteMock.mockResolvedValue(undefined);

    await expect(uploadClientDocument({
      clientId: 'c1', documentType: 'other', file, uploadedByKind: 'client', uploadedById: 'user-1', now,
    })).rejects.toThrow('db down');
    expect(deleteMock).toHaveBeenCalledWith('client-documents/c1/government_id/1-license.pdf');
    expect(hooksMock.onDocumentUploaded).not.toHaveBeenCalled();
  });
});

describe('uploadClientDocument evidence type', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    uploadMock.mockResolvedValue({ key: 'client-documents/c1/other/1-police.pdf', url: 'https://r2/x', size: 3 });
  });

  it('keeps a finer dispute-evidence code next to the document type', async () => {
    const ins = queryChain(undefined);
    dbMock.insert.mockReturnValue(ins);

    await uploadClientDocument({
      clientId: 'c1', documentType: 'other', evidenceType: 'police_report', file, uploadedByKind: 'staff', uploadedById: 'staff-1', now,
    });

    expect(ins.values).toHaveBeenCalledWith(expect.objectContaining({ documentType: 'other', evidenceType: 'police_report' }));
  });
});

describe('recordClientDocument', () => {
  beforeEach(() => vi.resetAllMocks());

  it('registers an already-stored client file as pending review', async () => {
    const ins = queryChain(undefined);
    dbMock.insert.mockReturnValue(ins);

    const result = await recordClientDocument({
      clientId: 'c1', documentType: 'credit_report', fileName: 'report.pdf', storageKey: 'portal-documents/user-1/report.pdf',
      fileSize: 10, mimeType: null, uploadedByKind: 'client', uploadedById: 'user-1', notes: null, now,
    });

    expect(result).toEqual({
      result: 'created', id: expect.any(String), reviewStatus: 'pending_review', storageKey: 'portal-documents/user-1/report.pdf',
    });
    expect(ins.values).toHaveBeenCalledWith(expect.objectContaining({
      fileUrl: 'portal-documents/user-1/report.pdf', reviewStatus: 'pending_review', uploadedByKind: 'client',
    }));
    expect(hooksMock.onDocumentUploaded).toHaveBeenCalledWith('c1', 'credit_report', 'client', now);
    expect(hooksMock.onDocumentAccepted).not.toHaveBeenCalled();
  });
});

describe('listClientDocuments', () => {
  beforeEach(() => vi.resetAllMocks());

  it('returns the client view without the storage key', async () => {
    const row = {
      id: 'd1', documentType: 'proof_of_address', fileName: 'bill.pdf', mimeType: 'application/pdf', fileSize: 9,
      uploadedByKind: 'client', reviewStatus: 'rejected', rejectionReason: 'Blurry', createdAt: now, reviewedAt: now,
    };
    const chain = queryChain([row]);
    dbMock.select.mockReturnValue(chain);

    const documents = await listClientDocuments('c1');

    expect(documents).toEqual([row]);
    const selection = dbMock.select.mock.calls[0][0] as Record<string, unknown>;
    expect(Object.keys(selection)).not.toContain('fileUrl');
    expect(chain.orderBy).toHaveBeenCalled();
  });
});

describe('listChecklistDocuments', () => {
  beforeEach(() => vi.resetAllMocks());

  it('reads the document type and review status of the client documents', async () => {
    const chain = queryChain([{ fileType: 'government_id', reviewStatus: 'accepted' }]);
    dbMock.select.mockReturnValue(chain);

    await expect(listChecklistDocuments('c1')).resolves.toEqual([{ fileType: 'government_id', reviewStatus: 'accepted' }]);
    expect(chain.where).toHaveBeenCalled();
  });
});
