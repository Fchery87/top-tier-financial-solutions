import { randomUUID } from 'crypto';
import { and, desc, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import {
  clientIdentityDocuments,
  type DocumentReviewStatus,
  type IdentityDocType,
  type UploaderKind,
} from '@/db/schema';
import { deleteFromR2, uploadToR2 } from '@/lib/r2-storage';
import type { DocumentChecklistInput } from '@/lib/document-checklist';
import { onDocumentAccepted, onDocumentUploaded } from '@/lib/client-requests/hooks';
import { encryptUserText, readableOptionalTextOrNotice, UNREADABLE_REASON_TEXT } from '@/lib/db-encryption';
export { decideDocumentReview } from '@/lib/client-documents/review-rules';

type DocumentExecutor = Pick<typeof db, 'select'>;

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
    notes: encryptUserText(input.notes ?? null),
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
  let created: CreatedDocument;
  try {
    created = await insertDocument({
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
  await runRequestHooks(input, created);
  return created;
}

/** Records a file the caller already stored under a key it controls (portal registration). */
export async function recordClientDocument(input: DocumentOwner & {
  fileName: string;
  storageKey: string;
  fileSize: number | null;
  mimeType: string | null;
}): Promise<CreatedDocument> {
  const created = await insertDocument(input);
  await runRequestHooks(input, created);
  return created;
}

/** After the row is written. The hooks never throw, so a request problem cannot fail the upload. */
async function runRequestHooks(input: DocumentOwner, created: CreatedDocument): Promise<void> {
  await onDocumentUploaded(input.clientId, input.documentType, input.uploadedByKind, input.now);
  // A staff upload is accepted on upload, so it fulfils the matching request at once.
  if (created.reviewStatus === 'accepted') {
    await onDocumentAccepted(input.clientId, input.documentType, input.now, input.uploadedByKind, created.id);
  }
}

export async function listClientDocuments(clientId: string): Promise<ClientDocumentView[]> {
  const rows = await db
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
  return rows.map((row) => ({
    ...row,
    rejectionReason: readableOptionalTextOrNotice(row.rejectionReason, UNREADABLE_REASON_TEXT),
  }));
}

/** Accepted documents of a client, shaped for buildDocumentChecklist (which also ignores anything not accepted). */
export async function listChecklistDocuments(clientId: string, executor: DocumentExecutor = db): Promise<DocumentChecklistInput[]> {
  return executor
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

/**
 * The storage key and file name of one document, only when it belongs to the given client (the IDOR guard for
 * downloads). Server-side only: never return the key to a browser.
 */
export async function findClientDocumentForDownload(
  clientId: string,
  documentId: string,
): Promise<{ key: string; fileName: string; mimeType: string | null } | null> {
  const [row] = await db
    .select({ key: clientIdentityDocuments.fileUrl, fileName: clientIdentityDocuments.fileName, mimeType: clientIdentityDocuments.mimeType })
    .from(clientIdentityDocuments)
    .where(and(eq(clientIdentityDocuments.id, documentId), eq(clientIdentityDocuments.clientId, clientId)))
    .limit(1);
  return row ?? null;
}
