import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({
  openRequest: vi.fn(),
  fulfilRequests: vi.fn(),
  listAcceptedDocumentTypes: vi.fn(),
  findEngagementClientId: vi.fn(),
  cancelWaitingRequests: vi.fn(),
  hasRequestForType: vi.fn(),
  hasPendingAgreement: vi.fn(),
}));
const logger = vi.hoisted(() => ({ logServerEvent: vi.fn() }));
vi.mock('@/lib/client-requests/store', () => store);
vi.mock('@/lib/server-logger', () => logger);

const now = new Date('2026-12-01T12:00:00Z');

describe('client request hooks', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    store.listAcceptedDocumentTypes.mockResolvedValue([]);
    store.hasRequestForType.mockResolvedValue(false);
    store.hasPendingAgreement.mockResolvedValue(false);
  });

  it('opens a sign_agreement request when an agreement is sent', async () => {
    const { onAgreementSent } = await import('@/lib/client-requests/hooks');
    await onAgreementSent('c-1', 'e-1', now);
    expect(store.openRequest).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'c-1', engagementId: 'e-1', kind: 'sign_agreement', requestedById: null }));
  });

  it('fulfils on signing', async () => {
    const { onAgreementSigned } = await import('@/lib/client-requests/hooks');
    await onAgreementSigned('c-1', now);
    expect(store.fulfilRequests).toHaveBeenCalledWith(expect.objectContaining({ kind: 'sign_agreement', fulfilledByKind: 'client' }));
    await onAgreementSigned('c-1', now, 'staff');
    expect(store.fulfilRequests).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'sign_agreement', fulfilledByKind: 'staff' }));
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

  it('closes every waiting re-import request, credited to the client, when the client uploads a credit report', async () => {
    const { onCreditReportImported } = await import('@/lib/client-requests/hooks');
    await onCreditReportImported('c-1', null, now, 'client');
    expect(store.fulfilRequests).toHaveBeenCalledWith({
      clientId: 'c-1', kind: 'upload_credit_report', requestedBefore: now, fulfilledByKind: 'client', now,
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

  it('cancels a stale sign_agreement request before opening a fresh one when an agreement is re-sent', async () => {
    const { onAgreementSent } = await import('@/lib/client-requests/hooks');
    await onAgreementSent('c-1', 'e-1', now);
    expect(store.cancelWaitingRequests).toHaveBeenCalledWith({ clientId: 'c-1', kind: 'sign_agreement', reason: 'superseded', now });
    expect(store.cancelWaitingRequests.mock.invocationCallOrder[0]).toBeLessThan(store.openRequest.mock.invocationCallOrder[0]);
  });

  it('cancels the sign_agreement request when the agreement is cancelled or expires', async () => {
    const { onAgreementCancelled, onAgreementExpired } = await import('@/lib/client-requests/hooks');
    await onAgreementCancelled('c-1', now);
    expect(store.cancelWaitingRequests).toHaveBeenLastCalledWith({ clientId: 'c-1', kind: 'sign_agreement', reason: 'agreement_cancelled', now });
    await onAgreementExpired('c-1', now);
    expect(store.cancelWaitingRequests).toHaveBeenLastCalledWith({ clientId: 'c-1', kind: 'sign_agreement', reason: 'agreement_expired', now });
  });

  it('keeps the sign_agreement request while another agreement is still waiting for a signature', async () => {
    store.hasPendingAgreement.mockResolvedValue(true);
    const { onAgreementCancelled } = await import('@/lib/client-requests/hooks');
    await onAgreementCancelled('c-1', now);
    expect(store.hasPendingAgreement).toHaveBeenCalledWith('c-1', now);
    expect(store.cancelWaitingRequests).not.toHaveBeenCalled();
  });

  it('never throws from the agreement close hooks', async () => {
    store.hasPendingAgreement.mockRejectedValue(new Error('db down'));
    const { onAgreementCancelled, onAgreementExpired } = await import('@/lib/client-requests/hooks');
    await expect(onAgreementCancelled('c-1', now)).resolves.toBeUndefined();
    await expect(onAgreementExpired('c-1', now)).resolves.toBeUndefined();
  });

  it('links the accepted document to the request it fulfils', async () => {
    const { onDocumentAccepted } = await import('@/lib/client-requests/hooks');
    await onDocumentAccepted('c-1', 'government_id', now, 'client', 'doc-1');
    expect(store.fulfilRequests).toHaveBeenCalledWith(expect.objectContaining({ documentId: 'doc-1', fulfilledByKind: 'client' }));
  });

  it('does not reopen on rejection when an accepted document of that type is on file', async () => {
    store.listAcceptedDocumentTypes.mockResolvedValue(['government_id']);
    const { onDocumentRejected } = await import('@/lib/client-requests/hooks');
    await onDocumentRejected('c-1', 'e-1', 'government_id', now);
    expect(store.openRequest).not.toHaveBeenCalled();
  });

  it('does not open a request for an optional type nobody asked for', async () => {
    const { onDocumentRejected } = await import('@/lib/client-requests/hooks');
    for (const type of ['other', 'correspondence', 'credit_report'] as const) {
      await onDocumentRejected('c-1', 'e-1', type, now);
    }
    expect(store.hasRequestForType).toHaveBeenCalledWith('c-1', 'other');
    expect(store.openRequest).not.toHaveBeenCalled();
  });

  it('reopens an optional type that was requested before', async () => {
    store.hasRequestForType.mockResolvedValue(true);
    const { onDocumentRejected } = await import('@/lib/client-requests/hooks');
    await onDocumentRejected('c-1', 'e-1', 'bureau_letter', now);
    expect(store.openRequest).toHaveBeenCalledWith(expect.objectContaining({ kind: 'upload_document', documentType: 'bureau_letter' }));
  });

  it('opens rejection requests on the given engagement as automatic', async () => {
    const { onDocumentRejected } = await import('@/lib/client-requests/hooks');
    await onDocumentRejected('c-1', 'e-1', 'government_id', now);
    expect(store.openRequest).toHaveBeenCalledWith({
      clientId: 'c-1', engagementId: 'e-1', kind: 'upload_document', documentType: 'government_id', requestedById: null, now,
    });
  });
});
