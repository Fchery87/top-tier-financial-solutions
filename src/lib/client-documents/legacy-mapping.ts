import { identityDocTypeEnum, type IdentityDocType } from '@/db/schema';

// Legacy client_documents.file_type values (and portal form values) that are not document types.
// 'identity_document' and 'proof_of_address' count toward the checklist today, so they keep that meaning.
const LEGACY: Record<string, IdentityDocType> = {
  id_document: 'government_id',
  identity_document: 'government_id',
  dispute_letter: 'correspondence',
};

const DOCUMENT_TYPES: ReadonlySet<string> = new Set(identityDocTypeEnum.enumValues);

function isIdentityDocType(value: string): value is IdentityDocType {
  return DOCUMENT_TYPES.has(value);
}

/**
 * Maps a legacy `file_type` to a document type. Must stay in step with the CASE in
 * drizzle/0059_unify_client_documents.sql, which copied the legacy rows.
 */
export function mapLegacyFileType(fileType: string | null): IdentityDocType {
  if (!fileType) return 'other';
  if (isIdentityDocType(fileType)) return fileType;
  return LEGACY[fileType] ?? 'other';
}
