import { and, eq, inArray } from 'drizzle-orm';
import { db } from '@/db/client';
import { clientIdentityDocuments } from '@/db/schema';
import { readableOptionalTextOrNotice } from '@/lib/db-encryption';

/**
 * Dispute evidence reads client_identity_documents only. The legacy client_documents table is retired:
 * migration 0067 remapped every evidence, enclosure and response-document id that pointed at it to the
 * client_identity_documents copy made by migration 0059 (and cleared the ones it could not map).
 *
 * Rules:
 * - a rejected document is never evidence; pending and accepted ones are;
 * - a document is evidence only for the client it belongs to.
 */
export type EvidenceDocument = {
  id: string;
  fileName: string;
  /** Dispute-evidence vocabulary (id_document, proof_of_address, police_report, ...). */
  fileType: string | null;
  fileUrl: string;
  fileSize: number | null;
  uploadedBy: 'client' | 'admin';
  notes: string | null;
  createdAt: Date | null;
};

export type EvidenceOwner = { id: string };

type IdentityRow = {
  id: string;
  clientId: string;
  documentType: string;
  evidenceType: string | null;
  fileName: string;
  fileUrl: string;
  fileSize: number | null;
  uploadedByKind: string;
  reviewStatus: string;
  notes: string | null;
  createdAt: Date | null;
};

/** The dispute-evidence code for a document: its finer evidence type, else its document type. */
export function toEvidenceFileType(documentType: string, evidenceType: string | null): string {
  if (evidenceType) return evidenceType;
  return documentType === 'government_id' ? 'id_document' : documentType;
}

/** The owner's non-rejected documents as evidence, newest first. */
export function toEvidenceDocuments(rows: IdentityRow[], owner: EvidenceOwner): EvidenceDocument[] {
  return rows
    .filter((row) => row.clientId === owner.id && row.reviewStatus !== 'rejected')
    .map((row) => ({
      id: row.id,
      fileName: row.fileName,
      fileType: toEvidenceFileType(row.documentType, row.evidenceType),
      fileUrl: row.fileUrl,
      fileSize: row.fileSize,
      uploadedBy: row.uploadedByKind === 'staff' ? 'admin' as const : 'client' as const,
      notes: readableOptionalTextOrNotice(row.notes),
      createdAt: row.createdAt,
    }))
    .sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0));
}

const identityColumns = {
  id: clientIdentityDocuments.id,
  clientId: clientIdentityDocuments.clientId,
  documentType: clientIdentityDocuments.documentType,
  evidenceType: clientIdentityDocuments.evidenceType,
  fileName: clientIdentityDocuments.fileName,
  fileUrl: clientIdentityDocuments.fileUrl,
  fileSize: clientIdentityDocuments.fileSize,
  uploadedByKind: clientIdentityDocuments.uploadedByKind,
  reviewStatus: clientIdentityDocuments.reviewStatus,
  notes: clientIdentityDocuments.notes,
  createdAt: clientIdentityDocuments.createdAt,
};

/** Every evidence document of the client, newest first. */
export async function listEvidenceDocuments(owner: EvidenceOwner): Promise<EvidenceDocument[]> {
  const rows: IdentityRow[] = await db
    .select(identityColumns)
    .from(clientIdentityDocuments)
    .where(eq(clientIdentityDocuments.clientId, owner.id));
  return toEvidenceDocuments(rows, owner);
}

/**
 * The requested documents that are valid evidence for the client. Ids that are missing, belong to
 * someone else or are rejected are left out, so callers compare the result with what they asked for.
 */
export async function loadEvidenceDocuments(owner: EvidenceOwner, ids: string[]): Promise<EvidenceDocument[]> {
  if (ids.length === 0) return [];
  const rows: IdentityRow[] = await db
    .select(identityColumns)
    .from(clientIdentityDocuments)
    .where(and(eq(clientIdentityDocuments.clientId, owner.id), inArray(clientIdentityDocuments.id, ids)));
  const requested = new Set(ids);
  return toEvidenceDocuments(rows, owner).filter((doc) => requested.has(doc.id));
}
