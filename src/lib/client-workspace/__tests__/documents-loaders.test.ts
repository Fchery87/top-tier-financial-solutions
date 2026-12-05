import { beforeEach, describe, expect, it, vi } from 'vitest';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const listDocumentsMock = vi.hoisted(() => vi.fn());
const listRequestsMock = vi.hoisted(() => vi.fn());

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  cache: <T extends (...args: never[]) => unknown>(fn: T) => fn,
}));
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }));
vi.mock('@/db/client', () => ({ db: {} }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: vi.fn() }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/client-documents/store', () => ({ listClientDocuments: listDocumentsMock }));
vi.mock('@/lib/client-requests/store', () => ({
  listClientRequests: listRequestsMock,
  loadRequestFacts: vi.fn(),
  WAITING_STATUSES: ['open', 'escalated'],
}));

import { loadCanWriteClient, loadClientDocuments, loadClientRequests, WorkspaceAccessError } from '@/lib/client-workspace/loaders';

beforeEach(() => {
  vi.resetAllMocks();
  requireCapabilityMock.mockResolvedValue({ id: 'staff-1' });
});

describe('documents tab loaders', () => {
  it('refuse without clients:read', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    await expect(loadClientDocuments('c1')).rejects.toBeInstanceOf(WorkspaceAccessError);
    await expect(loadClientRequests('c1')).rejects.toBeInstanceOf(WorkspaceAccessError);
    expect(listDocumentsMock).not.toHaveBeenCalled();
  });

  it('passes the client id through and returns the rows', async () => {
    listDocumentsMock.mockResolvedValue([{ id: 'd1' }]);
    expect(await loadClientDocuments('client-42')).toEqual([{ id: 'd1' }]);
    expect(listDocumentsMock).toHaveBeenCalledWith('client-42');
    listRequestsMock.mockResolvedValue([]);
    await loadClientRequests('client-42');
    expect(listRequestsMock).toHaveBeenCalledWith('client-42');
  });

  it('keeps only waiting document requests', async () => {
    listRequestsMock.mockResolvedValue([
      { id: 'a', kind: 'upload_document', status: 'open' },
      { id: 'b', kind: 'upload_document', status: 'escalated' },
      { id: 'c', kind: 'upload_document', status: 'fulfilled' },
      { id: 'd', kind: 'sign_agreement', status: 'open' },
    ]);
    expect((await loadClientRequests('c1')).map((r) => r.id)).toEqual(['a', 'b']);
  });

  it('loadCanWriteClient reports clients:write without throwing', async () => {
    expect(await loadCanWriteClient()).toBe(true);
    expect(requireCapabilityMock).toHaveBeenCalledWith('clients:write');
    requireCapabilityMock.mockResolvedValue(null);
    expect(await loadCanWriteClient()).toBe(false);
  });
});
