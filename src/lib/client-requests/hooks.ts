import type { IdentityDocType, UploaderKind } from '@/db/schema';
import {
  cancelWaitingRequests,
  findEngagementClientId,
  fulfilRequests,
  hasPendingAgreement,
  hasRequestForType,
  listAcceptedDocumentTypes,
  openRequest,
} from '@/lib/client-requests/store';
import { requiredDocumentsToRequest, shouldRequestAfterRejection } from '@/lib/client-requests/rules';
import type { EngagementLifecycleStage } from '@/lib/client-workspace/stages';
import { logServerEvent } from '@/lib/server-logger';

export { requiredDocumentsToRequest };

/**
 * Hooks open and close client requests after the action that caused them has committed.
 * Each one catches and logs its own failure and never throws, so a request problem can never
 * fail or roll back the signature, upload, review, import or stage change that called it.
 */
async function guarded(event: string, metadata: Record<string, unknown>, work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
  } catch (error) {
    logServerEvent({ level: 'error', event: `client_requests.hook.${event}.failed`, error, metadata });
  }
}

/**
 * A newly sent agreement starts a fresh request, so reminders count from this send. The hook runs after the new
 * agreement is stored, so any request still waiting belongs to an earlier agreement and is superseded.
 */
export async function onAgreementSent(clientId: string, engagementId: string | null, now: Date): Promise<void> {
  await guarded('agreement_sent', { clientId }, async () => {
    await cancelWaitingRequests({ clientId, kind: 'sign_agreement', reason: 'superseded', now });
    await openRequest({ clientId, engagementId, kind: 'sign_agreement', requestedById: null, now });
  });
}

/** Stops asking for a signature once no agreement is left to sign. */
async function closeSignatureRequest(clientId: string, reason: 'agreement_cancelled' | 'agreement_expired', now: Date): Promise<void> {
  if (await hasPendingAgreement(clientId, now)) return;
  await cancelWaitingRequests({ clientId, kind: 'sign_agreement', reason, now });
}

export async function onAgreementCancelled(clientId: string, now: Date): Promise<void> {
  await guarded('agreement_cancelled', { clientId }, () => closeSignatureRequest(clientId, 'agreement_cancelled', now));
}

export async function onAgreementExpired(clientId: string, now: Date): Promise<void> {
  await guarded('agreement_expired', { clientId }, () => closeSignatureRequest(clientId, 'agreement_expired', now));
}

/** The client signs in the portal; staff can also mark an agreement signed by hand (`fulfilledByKind: 'staff'`). */
export async function onAgreementSigned(clientId: string, now: Date, fulfilledByKind: 'client' | 'staff' = 'client'): Promise<void> {
  await guarded('agreement_signed', { clientId }, () =>
    fulfilRequests({ clientId, kind: 'sign_agreement', fulfilledByKind, now }));
}

/**
 * An upload alone fulfils nothing: a client upload waits for review, and only acceptance closes the request.
 * A staff upload is accepted at once, so its caller also calls onDocumentAccepted.
 */
export async function onDocumentUploaded(clientId: string, documentType: IdentityDocType, uploadedByKind: UploaderKind, now: Date): Promise<void> {
  // Deliberately a no-op today; it is the seam where upload-time request effects belong.
  void [clientId, documentType, uploadedByKind, now];
}

export async function onDocumentAccepted(
  clientId: string,
  documentType: IdentityDocType,
  now: Date,
  /** Who supplied the document: the client (accepted on review) or staff (accepted on upload). */
  uploadedByKind: UploaderKind = 'staff',
  /** The accepted document; it is linked to the request it fulfils. */
  documentId?: string,
): Promise<void> {
  await guarded('document_accepted', { clientId, documentType }, () =>
    fulfilRequests({
      clientId, kind: 'upload_document', documentType, fulfilledByKind: uploadedByKind, now,
      ...(documentId ? { documentId } : {}),
    }));
}

/**
 * Asks again for a rejected document, but only when it is still needed: a required type, or one the client was
 * asked for before, and never while an accepted document of the same type is on file.
 */
export async function onDocumentRejected(clientId: string, engagementId: string | null, documentType: IdentityDocType, now: Date): Promise<void> {
  await guarded('document_rejected', { clientId, documentType }, async () => {
    const acceptedTypes = await listAcceptedDocumentTypes(clientId);
    const hadRequestForType = await hasRequestForType(clientId, documentType);
    if (!shouldRequestAfterRejection({ documentType, acceptedTypes, hadRequestForType })) return;
    await openRequest({ clientId, engagementId, kind: 'upload_document', documentType, requestedById: null, now });
  });
}

/**
 * A report imported for the engagement closes the re-import requests that were opened before it. A credit report
 * the client uploads in the portal does too (`fulfilledByKind: 'client'`, no engagement): the client did what the
 * reminder asked, so reminders stop, and the upload waits in the Documents tab for staff to review and import.
 */
export async function onCreditReportImported(
  clientId: string,
  engagementId: string | null,
  now: Date,
  fulfilledByKind: 'system' | 'client' = 'system',
): Promise<void> {
  await guarded('credit_report_imported', { clientId }, () =>
    fulfilRequests({
      clientId,
      kind: 'upload_credit_report',
      // A report filed against no engagement still is a fresh report for the client.
      ...(engagementId ? { engagementId } : {}),
      requestedBefore: now,
      fulfilledByKind,
      now,
    }));
}

export async function onStageChanged(engagementId: string, stage: EngagementLifecycleStage, now: Date): Promise<void> {
  if (stage !== 'onboarding_documents_required') return;
  await guarded('stage_changed', { engagementId, stage }, async () => {
    const clientId = await findEngagementClientId(engagementId);
    if (!clientId) return;
    const accepted = await listAcceptedDocumentTypes(clientId);
    for (const documentType of requiredDocumentsToRequest(accepted)) {
      await openRequest({ clientId, engagementId, kind: 'upload_document', documentType, requestedById: null, now });
    }
  });
}
