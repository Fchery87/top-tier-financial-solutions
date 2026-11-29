import { and, eq, inArray, or } from 'drizzle-orm';
import { db } from '@/db/client';
import { clientDocuments, clientIdentityDocuments } from '@/db/schema';

/**
 * Dispute evidence reads both document tables: client_identity_documents (every upload since
 * migration 0059) and the read-only legacy client_documents. Ids from either table are valid
 * evidence, enclosure and response-document ids.
 *
 * Rules:
 * - a rejected document is never evidence; pending and accepted ones are;
 * - a migrated copy (same storage key as a legacy row) is shown once, under its legacy id, because
 *   existing disputes and packets already reference that id;
 * - a legacy row whose migrated copy was rejected is hidden too.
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

export type EvidenceOwner = { id: string; userId: string | null };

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

type LegacyRow = {
  id: string;
  userId: string;
  fileName: string;
  fileType: string | null;
  fileUrl: string;
  fileSize: number | null;
  uploadedBy: string | null;
  notes: string | null;
  createdAt: Date | null;
};

/** The dispute-evidence code for a document: its finer evidence type, else its document type. */
export function toEvidenceFileType(documentType: string, evidenceType: string | null): string {
  if (evidenceType) return evidenceType;
  return documentType === 'government_id' ? 'id_document' : documentType;
}

export function mergeEvidenceDocuments(
  identityRows: IdentityRow[],
  legacyRows: LegacyRow[],
  owner: EvidenceOwner,
): EvidenceDocument[] {
  const owned = identityRows.filter((row) => row.clientId === owner.id);
  const rejectedKeys = new Set(owned.filter((row) => row.reviewStatus === 'rejected').map((row) => row.fileUrl));

  const legacy = owner.userId === null
    ? []
    : legacyRows.filter((row) => row.userId === owner.userId && !rejectedKeys.has(row.fileUrl));
  const legacyKeys = new Set(legacy.map((row) => row.fileUrl));

  const current = owned.filter((row) => row.reviewStatus !== 'rejected' && !legacyKeys.has(row.fileUrl));

  const documents: EvidenceDocument[] = [
    ...current.map((row) => ({
      id: row.id,
      fileName: row.fileName,
      fileType: toEvidenceFileType(row.documentType, row.evidenceType),
      fileUrl: row.fileUrl,
      fileSize: row.fileSize,
      uploadedBy: row.uploadedByKind === 'staff' ? 'admin' as const : 'client' as const,
      notes: row.notes,
      createdAt: row.createdAt,
    })),
    ...legacy.map((row) => ({
      id: row.id,
      fileName: row.fileName,
      fileType: row.fileType,
      fileUrl: row.fileUrl,
      fileSize: row.fileSize,
      uploadedBy: row.uploadedBy === 'admin' ? 'admin' as const : 'client' as const,
      notes: row.notes,
      createdAt: row.createdAt,
    })),
  ];
  return documents.sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0));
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

const legacyColumns = {
  id: clientDocuments.id,
  userId: clientDocuments.userId,
  fileName: clientDocuments.fileName,
  fileType: clientDocuments.fileType,
  fileUrl: clientDocuments.fileUrl,
  fileSize: clientDocuments.fileSize,
  uploadedBy: clientDocuments.uploadedBy,
  notes: clientDocuments.notes,
  createdAt: clientDocuments.createdAt,
};

/** Every evidence document of the client, newest first. */
export async function listEvidenceDocuments(owner: EvidenceOwner): Promise<EvidenceDocument[]> {
  const legacyRows: LegacyRow[] = owner.userId === null
    ? []
    : await db.select(legacyColumns).from(clientDocuments).where(eq(clientDocuments.userId, owner.userId));
  const identityRows: IdentityRow[] = await db
    .select(identityColumns)
    .from(clientIdentityDocuments)
    .where(eq(clientIdentityDocuments.clientId, owner.id));
  return mergeEvidenceDocuments(identityRows, legacyRows, owner);
}

/**
 * The requested documents that are valid evidence for the client. Ids that are missing, belong to
 * someone else or are rejected are left out, so callers compare the result with what they asked for.
 */
export async function loadEvidenceDocuments(owner: EvidenceOwner, ids: string[]): Promise<EvidenceDocument[]> {
  if (ids.length === 0) return [];
  const legacyRows: LegacyRow[] = owner.userId === null
    ? []
    : await db
      .select(legacyColumns)
      .from(clientDocuments)
      .where(and(inArray(clientDocuments.id, ids), eq(clientDocuments.userId, owner.userId)));
  // Also read the migrated copies of those legacy rows, so a rejected copy hides its legacy row.
  const legacyKeys = legacyRows.map((row) => row.fileUrl);
  const identityRows: IdentityRow[] = await db
    .select(identityColumns)
    .from(clientIdentityDocuments)
    .where(and(
      eq(clientIdentityDocuments.clientId, owner.id),
      legacyKeys.length > 0
        ? or(inArray(clientIdentityDocuments.id, ids), inArray(clientIdentityDocuments.fileUrl, legacyKeys))
        : inArray(clientIdentityDocuments.id, ids),
    ));
  const requested = new Set(ids);
  return mergeEvidenceDocuments(identityRows, legacyRows, owner).filter((doc) => requested.has(doc.id));
}
