import { randomUUID } from 'crypto';
import { and, desc, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import {
  clientIdentityDocuments,
  serviceEngagements,
  type DocumentReviewStatus,
  type IdentityDocType,
  type UploaderKind,
} from '@/db/schema';
import { deleteFromR2, uploadToR2 } from '@/lib/r2-storage';
import type { DocumentChecklistInput } from '@/lib/document-checklist';
import { recordAdminActivity } from '@/lib/admin-activity';
import { syncComplianceGate } from '@/lib/compliance-gate-sync';
import { triggerAutomation } from '@/lib/email-service';
import { logServerEvent } from '@/lib/server-logger';
import {
  decideDocumentReview,
  documentTypeLabel,
  type DocumentReviewDecision,
} from '@/lib/client-documents/review-rules';

export { decideDocumentReview } from '@/lib/client-documents/review-rules';

/** What a client or staff screen may see about a document. The storage key is deliberately absent. */
export type ClientDocumentView = {
  id: string;
  documentType: IdentityDocType;
  fileName: string;
  mimeType: string | null;
  fileSize: number | null;
  uploadedByKind: UploaderKind;
  reviewStatus: DocumentReviewStatus;
  rejectionReason: string | null;
  createdAt: Date | null;
  reviewedAt: Date | null;
};

type CreatedDocument = {
  result: 'created';
  id: string;
  reviewStatus: 'pending_review' | 'accepted';
  /** Server-side only. Return it to the browser only where a route already exposed the key. */
  storageKey: string;
};

/** Staff uploads count at once; a client upload waits for staff review before it counts. */
export function initialReviewStatus(kind: UploaderKind): 'pending_review' | 'accepted' {
  return kind === 'staff' ? 'accepted' : 'pending_review';
}

type DocumentOwner = {
  clientId: string;
  documentType: IdentityDocType;
  uploadedByKind: UploaderKind;
  uploadedById: string | null;
  clientRequestId?: string | null;
  notes?: string | null;
  /** Dispute-evidence code (e.g. police_report) when it is finer than documentType. */
  evidenceType?: string | null;
  now: Date;
};

async function insertDocument(input: DocumentOwner & {
  fileName: string;
  storageKey: string;
  fileSize: number | null;
  mimeType: string | null;
}): Promise<CreatedDocument> {
  const id = randomUUID();
  const reviewStatus = initialReviewStatus(input.uploadedByKind);
  // A staff upload is accepted on upload, so the uploader is recorded as its reviewer.
  const reviewedByUploader = reviewStatus === 'accepted';
  await db.insert(clientIdentityDocuments).values({
    id,
    clientId: input.clientId,
    documentType: input.documentType,
    fileName: input.fileName,
    fileUrl: input.storageKey,
    fileSize: input.fileSize,
    mimeType: input.mimeType,
    uploadedById: input.uploadedById,
    uploadedByKind: input.uploadedByKind,
    reviewStatus,
    reviewedById: reviewedByUploader ? input.uploadedById : null,
    reviewedAt: reviewedByUploader ? input.now : null,
    clientRequestId: input.clientRequestId ?? null,
    evidenceType: input.evidenceType ?? null,
    notes: input.notes ?? null,
    createdAt: input.now,
  });
  return { result: 'created', id, reviewStatus, storageKey: input.storageKey };
}

/** The one write path for a new document file: stores it in R2, then records it. */
export async function uploadClientDocument(input: DocumentOwner & {
  file: { buffer: Buffer; name: string; type: string; size: number };
}): Promise<CreatedDocument> {
  const uploaded = await uploadToR2(
    input.file.buffer,
    input.file.name,
    input.file.type,
    `client-documents/${input.clientId}/${input.documentType}`,
  );
  try {
    return await insertDocument({
      ...input,
      fileName: input.file.name,
      storageKey: uploaded.key,
      fileSize: uploaded.size,
      mimeType: input.file.type,
    });
  } catch (error) {
    await discardUpload(uploaded.key);
    throw error;
  }
}

/** Records a file the caller already stored under a key it controls (portal registration). */
export async function recordClientDocument(input: DocumentOwner & {
  fileName: string;
  storageKey: string;
  fileSize: number | null;
  mimeType: string | null;
}): Promise<CreatedDocument> {
  return insertDocument(input);
}

export async function listClientDocuments(clientId: string): Promise<ClientDocumentView[]> {
  return db
    .select({
      id: clientIdentityDocuments.id,
      documentType: clientIdentityDocuments.documentType,
      fileName: clientIdentityDocuments.fileName,
      mimeType: clientIdentityDocuments.mimeType,
      fileSize: clientIdentityDocuments.fileSize,
      uploadedByKind: clientIdentityDocuments.uploadedByKind,
      reviewStatus: clientIdentityDocuments.reviewStatus,
      rejectionReason: clientIdentityDocuments.rejectionReason,
      createdAt: clientIdentityDocuments.createdAt,
      reviewedAt: clientIdentityDocuments.reviewedAt,
    })
    .from(clientIdentityDocuments)
    .where(eq(clientIdentityDocuments.clientId, clientId))
    .orderBy(desc(clientIdentityDocuments.createdAt));
}

/** Accepted documents of a client, shaped for buildDocumentChecklist (which also ignores anything not accepted). */
export async function listChecklistDocuments(clientId: string): Promise<DocumentChecklistInput[]> {
  return db
    .select({ fileType: clientIdentityDocuments.documentType, reviewStatus: clientIdentityDocuments.reviewStatus })
    .from(clientIdentityDocuments)
    .where(and(
      eq(clientIdentityDocuments.clientId, clientId),
      eq(clientIdentityDocuments.reviewStatus, 'accepted'),
    ));
}

/** Best effort: an object no row references is harmless, and a failure here must not mask the real error. */
async function discardUpload(key: string): Promise<void> {
  try {
    await deleteFromR2(key);
  } catch {
    // Orphaned object; nothing links to it.
  }
}

export type ReviewClientDocumentResult =
  | { result: 'updated'; reviewStatus: 'accepted' | 'rejected' }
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
        rejectionReason: verdict.next === 'rejected' ? reason : null,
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
        ...(verdict.next === 'rejected' ? { reason } : {}),
      },
    });
    return true;
  });
  if (!updated) {
    return { result: 'rejected', status: 409, code: 'ALREADY_REVIEWED', error: 'This document was just reviewed by someone else' };
  }

  // After commit. A failure here must not undo or hide the review, so each step logs its own error.
  await resyncGateForClient(input.clientId, input.now);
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
  return { result: 'updated', reviewStatus: verdict.next };
}

/** Accepting or rejecting a document changes which gate checks pass, so refresh the client's active engagement. */
async function resyncGateForClient(clientId: string, now: Date): Promise<void> {
  try {
    const engagements = await db
      .select({ id: serviceEngagements.id })
      .from(serviceEngagements)
      .where(and(eq(serviceEngagements.clientId, clientId), eq(serviceEngagements.status, 'active')));
    for (const engagement of engagements) {
      await syncComplianceGate(engagement.id, now);
    }
  } catch (error) {
    logServerEvent({ level: 'error', event: 'client_documents.review.gate_sync_failed', error });
  }
}
