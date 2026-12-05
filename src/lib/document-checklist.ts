import type { DocumentReviewStatus } from '@/db/schema';

export type DocumentChecklistInput = {
  fileType: string | null;
  /** Required so no caller can count a document staff have not accepted. */
  reviewStatus: DocumentReviewStatus;
};

const requiredDocumentChecklist = [
  { key: 'identity_document', label: 'Identity document', matchingTypes: ['government_id'] },
  { key: 'proof_of_address', label: 'Proof of address', matchingTypes: ['proof_of_address'] },
] as const;

export function buildDocumentChecklist(documents: DocumentChecklistInput[]) {
  const acceptedTypes = new Set(
    documents
      .filter((document) => document.reviewStatus === 'accepted')
      .map((document) => document.fileType)
      .filter(Boolean),
  );

  return requiredDocumentChecklist.map((item) => ({
    key: item.key,
    label: item.label,
    completed: item.matchingTypes.some((type) => acceptedTypes.has(type)),
  }));
}
