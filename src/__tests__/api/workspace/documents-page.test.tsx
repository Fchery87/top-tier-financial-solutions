import { beforeEach, describe, expect, it, vi } from 'vitest';

const redirectMock = vi.hoisted(() => vi.fn((path: string) => { throw new Error(`REDIRECT:${path}`); }));
const access = vi.hoisted(() => vi.fn());
const docs = vi.hoisted(() => vi.fn());
const reqs = vi.hoisted(() => vi.fn());
const canWrite = vi.hoisted(() => vi.fn());

vi.mock('next/navigation', () => ({ redirect: redirectMock }));
vi.mock('@/lib/mfa', () => ({ MFA_ENROLLMENT_PATH: '/settings/security' }));
vi.mock('@/lib/client-workspace/loaders', () => {
  class WorkspaceAccessError extends Error {
    mfaEnrollmentRequired: boolean;
    constructor(o: { mfaEnrollmentRequired?: boolean } = {}) { super('denied'); this.mfaEnrollmentRequired = o.mfaEnrollmentRequired ?? false; }
  }
  return { WorkspaceAccessError, loadClientAccess: access, loadClientDocuments: docs, loadClientRequests: reqs, loadCanWriteClient: canWrite };
});
vi.mock('@/components/workspace/client-detail/DocumentsTab', () => ({ DocumentsTab: () => null }));

import { WorkspaceAccessError } from '@/lib/client-workspace/loaders';
import DocumentsPage from '@/app/workspace/clients/[id]/(tabs)/documents/page';

const params = Promise.resolve({ id: 'c1' });

beforeEach(() => {
  vi.clearAllMocks();
  access.mockResolvedValue(true);
  docs.mockResolvedValue([{ id: 'd1', documentType: 'other', fileName: 'a.pdf', uploadedByKind: 'staff', reviewStatus: 'accepted', rejectionReason: null, createdAt: new Date('2026-11-01T00:00:00Z'), fileUrl: 'secret-key' }]);
  reqs.mockResolvedValue([]);
  canWrite.mockResolvedValue(true);
});

describe('documents page', () => {
  it('redirects to /workspace and loads nothing when access is refused', async () => {
    access.mockRejectedValue(new WorkspaceAccessError());
    await expect(DocumentsPage({ params })).rejects.toThrow('REDIRECT:/workspace');
    expect(docs).not.toHaveBeenCalled();
  });

  it('redirects to the MFA route for an MFA refusal', async () => {
    access.mockRejectedValue(new WorkspaceAccessError({ mfaEnrollmentRequired: true }));
    await expect(DocumentsPage({ params })).rejects.toThrow('REDIRECT:/settings/security');
  });

  it('redirects to the client list when the client does not exist', async () => {
    access.mockResolvedValue(false);
    await expect(DocumentsPage({ params })).rejects.toThrow('REDIRECT:/workspace/clients');
    expect(docs).not.toHaveBeenCalled();
  });

  it('passes canWrite and only the minimal document fields', async () => {
    canWrite.mockResolvedValue(false);
    const element = (await DocumentsPage({ params })) as { props: { canWrite: boolean; documents: Record<string, unknown>[] } };
    expect(element.props.canWrite).toBe(false);
    expect(Object.keys(element.props.documents[0]).sort()).toEqual(
      ['createdAt', 'documentType', 'fileName', 'id', 'rejectionReason', 'reviewStatus', 'uploadedByKind'],
    );
  });
});
