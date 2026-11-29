import type { DocumentReviewStatus, IdentityDocType } from '@/db/schema';

export type DocumentReviewDecision = 'accept' | 'reject';

export type DocumentReviewVerdict =
  | { ok: true; next: 'accepted' | 'rejected' }
  | { ok: false; code: 'ALREADY_REVIEWED' | 'REASON_REQUIRED'; error: string };

/** Pure review rules, kept apart from the store so tests need no database. */
export function decideDocumentReview(input: {
  reviewStatus: DocumentReviewStatus;
  decision: DocumentReviewDecision;
  reason: string | null;
}): DocumentReviewVerdict {
  if (input.reviewStatus === 'rejected') {
    return { ok: false, code: 'ALREADY_REVIEWED', error: 'This document was already rejected; the client must upload a new one' };
  }
  if (input.decision === 'accept') {
    return input.reviewStatus === 'accepted'
      ? { ok: false, code: 'ALREADY_REVIEWED', error: 'This document is already accepted' }
      : { ok: true, next: 'accepted' };
  }
  if (!input.reason?.trim()) {
    return { ok: false, code: 'REASON_REQUIRED', error: 'Give the client a reason so they know what to upload' };
  }
  return { ok: true, next: 'rejected' };
}

const DOCUMENT_TYPE_LABELS: Record<IdentityDocType, string> = {
  government_id: 'government ID',
  ssn_card: 'Social Security card',
  proof_of_address: 'proof of address',
  credit_report: 'credit report',
  agreement_copy: 'copy of your agreement',
  bureau_letter: 'bureau letter',
  correspondence: 'correspondence',
  other: 'document',
};

export function documentTypeLabel(type: IdentityDocType): string {
  return DOCUMENT_TYPE_LABELS[type];
}
