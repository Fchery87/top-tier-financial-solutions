import type { DocumentReviewStatus, IdentityDocType } from '@/db/schema';

/** The documents the derived Compliance Gate checks need (identity document and proof of address). */
export const REQUIRED_DOCUMENT_TYPES: readonly IdentityDocType[] = ['government_id', 'proof_of_address'];

/** Required document types the client has not yet had accepted, in gate order. */
export function requiredDocumentsToRequest(acceptedTypes: readonly IdentityDocType[]): IdentityDocType[] {
  const accepted = new Set(acceptedTypes);
  return REQUIRED_DOCUMENT_TYPES.filter((type) => !accepted.has(type));
}

type DocumentRow = { documentType: IdentityDocType; reviewStatus: DocumentReviewStatus; createdAt: Date | null };

/**
 * Rejected documents still waiting for a replacement: a rejection stops counting once a newer
 * document of the same type has been uploaded, whatever that upload's own review status is.
 */
export function countUnresolvedRejections(documents: readonly DocumentRow[]): number {
  const time = (row: DocumentRow) => row.createdAt?.getTime() ?? 0;
  return documents.filter((row) => row.reviewStatus === 'rejected'
    && !documents.some((other) => other !== row && other.documentType === row.documentType && time(other) > time(row))).length;
}
