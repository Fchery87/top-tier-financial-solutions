/**
 * Every reason a removal can be held for staff review. Detection, bureau letters and parser review store one of these;
 * the billing screen has a text for each, so adding one here without a text does not compile.
 */
export const REVIEW_REASONS = [
  'possible_transfer',
  'weak_candidate',
  'no_tradeline_identity',
  'pre_terms_dispute',
  'not_negative_at_bureau',
  'item_types_disagree',
  'manual_item',
  'joined_without_key',
  'other_letter_unreadable',
  'letter_contradicted_by_report',
  'proof_report_rejected',
  'backfill',
  'backfill_without_report',
] as const;
export type ReviewReason = (typeof REVIEW_REASONS)[number];

/** Reasons a past deletion can carry beside "backfill" itself. */
export type BackfillDetailReason = Exclude<ReviewReason, 'backfill' | 'backfill_without_report' | 'proof_report_rejected' | 'letter_contradicted_by_report' | 'other_letter_unreadable'>;
