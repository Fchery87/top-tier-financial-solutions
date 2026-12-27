import { and, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { clientIdentityDocuments, serviceEngagements } from '@/db/schema';
import { recordAdminActivity } from '@/lib/admin-activity';
import { syncComplianceGate } from '@/lib/compliance-gate-sync';
import { triggerAutomation } from '@/lib/email-service';
import { logServerEvent } from '@/lib/server-logger';
import { onDocumentAccepted, onDocumentRejected } from '@/lib/client-requests/hooks';
import { encryptOptionalText } from '@/lib/db-encryption';
import {
  decideDocumentReview,
  documentTypeLabel,
  type DocumentReviewDecision,
} from '@/lib/client-documents/review-rules';

export { decideDocumentReview };

export type ReviewClientDocumentResult =
  | {
      result: 'updated';
      reviewStatus: 'accepted' | 'rejected';
      /** Active engagements loaded for the gate resync, so later steps need not query them again. */
      engagementIds: string[];
    }
  | { result: 'rejected'; status: 400 | 404 | 409; code: 'NOT_FOUND' | 'ALREADY_REVIEWED' | 'REASON_REQUIRED'; error: string };

/**
 * Staff accept or reject of one document. The update only applies while the status is still the one
 * the decision was made against, so two staff cannot both review the same document.
 */
export async function reviewClientDocument(input: {
  clientId: string;
  documentId: string;
  decision: DocumentReviewDecision;
  reason: string | null;
  actorUserId: string;
  now: Date;
}): Promise<ReviewClientDocumentResult> {
  const [document] = await db
    .select({
      id: clientIdentityDocuments.id,
      documentType: clientIdentityDocuments.documentType,
      reviewStatus: clientIdentityDocuments.reviewStatus,
      uploadedByKind: clientIdentityDocuments.uploadedByKind,
    })
    .from(clientIdentityDocuments)
    .where(and(
      eq(clientIdentityDocuments.id, input.documentId),
      eq(clientIdentityDocuments.clientId, input.clientId),
    ))
    .limit(1);
  if (!document) {
    return { result: 'rejected', status: 404, code: 'NOT_FOUND', error: 'Document not found' };
  }

  const reason = input.reason?.trim() || null;
  const verdict = decideDocumentReview({ reviewStatus: document.reviewStatus, decision: input.decision, reason });
  if (!verdict.ok) {
    return { result: 'rejected', status: verdict.code === 'REASON_REQUIRED' ? 400 : 409, code: verdict.code, error: verdict.error };
  }

  const updated = await db.transaction(async (tx) => {
    const rows = await tx
      .update(clientIdentityDocuments)
      .set({
        reviewStatus: verdict.next,
        reviewedById: input.actorUserId,
        reviewedAt: input.now,
        rejectionReason: verdict.next === 'rejected' ? encryptOptionalText(reason) : null,
      })
      .where(and(
        eq(clientIdentityDocuments.id, input.documentId),
        eq(clientIdentityDocuments.clientId, input.clientId),
        // Only the status this decision was made against; a concurrent review makes this match nothing.
        eq(clientIdentityDocuments.reviewStatus, document.reviewStatus),
      ))
      .returning({ id: clientIdentityDocuments.id });
    if (rows.length === 0) return false;
    await recordAdminActivity(tx, {
      actorUserId: input.actorUserId,
      action: verdict.next === 'accepted' ? 'client_document.accepted' : 'client_document.rejected',
      subjectType: 'client_record',
      subjectId: input.clientId,
      metadata: {
        documentId: input.documentId,
        documentType: document.documentType,
        previousStatus: document.reviewStatus,
      },
    });
    return true;
  });
  if (!updated) {
    return { result: 'rejected', status: 409, code: 'ALREADY_REVIEWED', error: 'This document was just reviewed by someone else' };
  }

  // After commit. A failure here must not undo or hide the review, so each step logs its own error.
  const engagementIds = await resyncGateForClient(input.clientId, input.now);
  // Request hooks never throw; they close the matching request on accept and reopen it on reject.
  if (verdict.next === 'accepted') {
    await onDocumentAccepted(input.clientId, document.documentType, input.now, document.uploadedByKind, input.documentId);
  } else {
    await onDocumentRejected(input.clientId, engagementIds[0] ?? null, document.documentType, input.now);
  }
  if (verdict.next === 'rejected') {
    try {
      await triggerAutomation('document_rejected', input.clientId, {
        document_type_label: documentTypeLabel(document.documentType),
        rejection_reason: reason ?? '',
      });
    } catch (error) {
      logServerEvent({ level: 'error', event: 'client_documents.review.email_failed', error });
    }
  }
  return { result: 'updated', reviewStatus: verdict.next, engagementIds };
}

/** Accepting or rejecting a document changes which gate checks pass, so refresh the client's active engagement. */
export async function resyncGateForClient(clientId: string, now: Date): Promise<string[]> {
  let engagementIds: string[] = [];
  try {
    const engagements = await db
      .select({ id: serviceEngagements.id })
      .from(serviceEngagements)
      .where(and(eq(serviceEngagements.clientId, clientId), eq(serviceEngagements.status, 'active')));
    engagementIds = engagements.map((engagement) => engagement.id);
    for (const id of engagementIds) {
      await syncComplianceGate(id, now);
    }
  } catch (error) {
    logServerEvent({ level: 'error', event: 'client_documents.review.gate_sync_failed', error });
  }
  return engagementIds;
}
