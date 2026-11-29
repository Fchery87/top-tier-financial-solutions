import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({
  openRequest: vi.fn(),
  fulfilRequests: vi.fn(),
  listAcceptedDocumentTypes: vi.fn(),
  findEngagementClientId: vi.fn(),
}));
const logger = vi.hoisted(() => ({ logServerEvent: vi.fn() }));
vi.mock('@/lib/client-requests/store', () => store);
vi.mock('@/lib/server-logger', () => logger);

const now = new Date('2026-12-01T12:00:00Z');

describe('client request hooks', () => {
  beforeEach(() => vi.resetAllMocks());

  it('opens a sign_agreement request when an agreement is sent', async () => {
    const { onAgreementSent } = await import('@/lib/client-requests/hooks');
    await onAgreementSent('c-1', 'e-1', now);
    expect(store.openRequest).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'c-1', engagementId: 'e-1', kind: 'sign_agreement', requestedById: null }));
  });

  it('fulfils on signing', async () => {
    const { onAgreementSigned } = await import('@/lib/client-requests/hooks');
    await onAgreementSigned('c-1', now);
    expect(store.fulfilRequests).toHaveBeenCalledWith(expect.objectContaining({ kind: 'sign_agreement', fulfilledByKind: 'client' }));
  });

  it('fulfils a document request only when the document is accepted, not on upload', async () => {
    const { onDocumentUploaded, onDocumentAccepted } = await import('@/lib/client-requests/hooks');
    await onDocumentUploaded('c-1', 'proof_of_address', 'client', now);
    expect(store.fulfilRequests).not.toHaveBeenCalled();
    await onDocumentAccepted('c-1', 'proof_of_address', now);
    expect(store.fulfilRequests).toHaveBeenCalledWith(expect.objectContaining({ kind: 'upload_document', documentType: 'proof_of_address' }));
  });

  it('reopens a document request on rejection', async () => {
    const { onDocumentRejected } = await import('@/lib/client-requests/hooks');
    await onDocumentRejected('c-1', 'e-1', 'government_id', now);
    expect(store.openRequest).toHaveBeenCalledWith(expect.objectContaining({ kind: 'upload_document', documentType: 'government_id' }));
  });

  it('opens requests for each missing required document at onboarding', async () => {
    const { requiredDocumentsToRequest } = await import('@/lib/client-requests/hooks');
    expect(requiredDocumentsToRequest(['government_id'])).toEqual(['proof_of_address']);
    expect(requiredDocumentsToRequest([])).toEqual(['government_id', 'proof_of_address']);
  });

  it('never throws when the store fails', async () => {
    store.openRequest.mockRejectedValue(new Error('db down'));
    const { onAgreementSent } = await import('@/lib/client-requests/hooks');
    await expect(onAgreementSent('c-1', 'e-1', now)).resolves.toBeUndefined();
    expect(logger.logServerEvent).toHaveBeenCalledWith(expect.objectContaining({ level: 'error' }));
  });

  it('never throws from any hook when the store fails', async () => {
    for (const fn of Object.values(store)) fn.mockRejectedValue(new Error('db down'));
    const hooks = await import('@/lib/client-requests/hooks');
    await expect(hooks.onAgreementSigned('c-1', now)).resolves.toBeUndefined();
    await expect(hooks.onDocumentUploaded('c-1', 'government_id', 'staff', now)).resolves.toBeUndefined();
    await expect(hooks.onDocumentAccepted('c-1', 'government_id', now)).resolves.toBeUndefined();
    await expect(hooks.onDocumentRejected('c-1', null, 'government_id', now)).resolves.toBeUndefined();
    await expect(hooks.onCreditReportImported('c-1', 'e-1', now)).resolves.toBeUndefined();
    await expect(hooks.onStageChanged('e-1', 'onboarding_documents_required', now)).resolves.toBeUndefined();
  });

  it('opens one automatic request per missing required document when onboarding needs documents', async () => {
    store.findEngagementClientId.mockResolvedValue('c-1');
    store.listAcceptedDocumentTypes.mockResolvedValue(['government_id', 'other']);
    store.openRequest.mockResolvedValue({ result: 'opened', id: 'r-1' });
    const { onStageChanged } = await import('@/lib/client-requests/hooks');
    await onStageChanged('e-1', 'onboarding_documents_required', now);
    expect(store.listAcceptedDocumentTypes).toHaveBeenCalledWith('c-1');
    expect(store.openRequest).toHaveBeenCalledTimes(1);
    expect(store.openRequest).toHaveBeenCalledWith({
      clientId: 'c-1', engagementId: 'e-1', kind: 'upload_document', documentType: 'proof_of_address', requestedById: null, now,
    });
  });

  it('does nothing for other stages', async () => {
    const { onStageChanged } = await import('@/lib/client-requests/hooks');
    await onStageChanged('e-1', 'active_dispute_cycle', now);
    expect(store.findEngagementClientId).not.toHaveBeenCalled();
    expect(store.openRequest).not.toHaveBeenCalled();
  });

  it('fulfils credit report requests for the engagement opened before the import', async () => {
    const { onCreditReportImported } = await import('@/lib/client-requests/hooks');
    await onCreditReportImported('c-1', 'e-1', now);
    expect(store.fulfilRequests).toHaveBeenCalledWith({
      clientId: 'c-1', kind: 'upload_credit_report', engagementId: 'e-1', requestedBefore: now, fulfilledByKind: 'system', now,
    });
  });

  it('credits an accepted document to whoever uploaded it (staff unless told otherwise)', async () => {
    const { onDocumentAccepted } = await import('@/lib/client-requests/hooks');
    await onDocumentAccepted('c-1', 'government_id', now);
    expect(store.fulfilRequests).toHaveBeenLastCalledWith({
      clientId: 'c-1', kind: 'upload_document', documentType: 'government_id', fulfilledByKind: 'staff', now,
    });
    await onDocumentAccepted('c-1', 'government_id', now, 'client');
    expect(store.fulfilRequests).toHaveBeenLastCalledWith(expect.objectContaining({ fulfilledByKind: 'client' }));
  });

  it('opens rejection requests on the given engagement as automatic', async () => {
    const { onDocumentRejected } = await import('@/lib/client-requests/hooks');
    await onDocumentRejected('c-1', 'e-1', 'government_id', now);
    expect(store.openRequest).toHaveBeenCalledWith({
      clientId: 'c-1', engagementId: 'e-1', kind: 'upload_document', documentType: 'government_id', requestedById: null, now,
    });
  });
});
