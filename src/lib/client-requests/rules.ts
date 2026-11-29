import type { DocumentReviewStatus, IdentityDocType } from '@/db/schema';

/** The documents the derived Compliance Gate checks need (identity document and proof of address). */
export const REQUIRED_DOCUMENT_TYPES: readonly IdentityDocType[] = ['government_id', 'proof_of_address'];

/** Required document types the client has not yet had accepted, in gate order. */
export function requiredDocumentsToRequest(acceptedTypes: readonly IdentityDocType[]): IdentityDocType[] {
  const accepted = new Set(acceptedTypes);
  return REQUIRED_DOCUMENT_TYPES.filter((type) => !accepted.has(type));
}

/**
 * Whether rejecting a document should (re)open a request for its type. Never when an accepted document of
 * that type is still on file. Otherwise only for a required type, or a type the client was asked for before.
 */
export function shouldRequestAfterRejection(input: {
  documentType: IdentityDocType;
  acceptedTypes: readonly IdentityDocType[];
  hadRequestForType: boolean;
}): boolean {
  if (input.acceptedTypes.includes(input.documentType)) return false;
  return REQUIRED_DOCUMENT_TYPES.includes(input.documentType) || input.hadRequestForType;
}

type DocumentRow = { id: string; documentType: IdentityDocType; reviewStatus: DocumentReviewStatus; createdAt: Date | null };

/** Orders uploads by time, then id, so equal or missing timestamps still give one newest document. */
function isNewer(other: DocumentRow, row: DocumentRow): boolean {
  const otherTime = other.createdAt?.getTime() ?? 0;
  const rowTime = row.createdAt?.getTime() ?? 0;
  return otherTime !== rowTime ? otherTime > rowTime : other.id > row.id;
}

/**
 * Rejected documents still waiting for a replacement: a rejection stops counting once a newer
 * document of the same type has been uploaded, whatever that upload's own review status is.
 * At most one rejection per type counts.
 */
export function countUnresolvedRejections(documents: readonly DocumentRow[]): number {
  return documents.filter((row) => row.reviewStatus === 'rejected'
    && !documents.some((other) => other.id !== row.id && other.documentType === row.documentType && isNewer(other, row))).length;
}
