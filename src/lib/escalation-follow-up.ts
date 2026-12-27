/**
 * The stored skip reasons the automation screen lists, as ids and reasons only. `no_longer_eligible` is left out: the
 * next run looks at that dispute again and staff have nothing to do.
 */
export const FOLLOW_UP_REASONS = [
  'letter_identity_incomplete', 'engagement_refused', 'letter_generation_refused', 'bureau_letter_refused', 'newer_dispute_result', 'not_disputing', 'manual_follow_up', 'company_letter', 'account_number_unreadable', 'error',
] as const;
export type FollowUpReason = (typeof FOLLOW_UP_REASONS)[number];

export const FOLLOW_UP_ITEM_KINDS = ['personal_info', 'inquiry', 'secondary_bureau', 'combined'] as const;
export type FollowUpItemKind = (typeof FOLLOW_UP_ITEM_KINDS)[number];

/** The recorded fact a refused bureau letter is waiting for. */
export const FOLLOW_UP_MISSING_FACTS = [
  'passed deadline', 'response deadline', 'response result', 'frivolous-notice reason', 'new facts', 'reporting-period end',
] as const;
export type FollowUpMissingFact = (typeof FOLLOW_UP_MISSING_FACTS)[number];

export interface ManualFollowUpItem {
  missing?: FollowUpMissingFact;
  dispute_id: string;
  reason: FollowUpReason;
  item_kind?: FollowUpItemKind;
}

const LIMIT = 25;

export function manualFollowUpFrom(record: unknown): { total: number; items: ManualFollowUpItem[] } {
  const { dryRun, skipReasons } = (record && typeof record === 'object' ? record : {}) as { dryRun?: unknown; skipReasons?: unknown };
  const stored: unknown[] = dryRun === false && Array.isArray(skipReasons) ? skipReasons : [];
  const items = stored.flatMap((value): ManualFollowUpItem[] => {
    const entry = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
    const reason = FOLLOW_UP_REASONS.find((candidate) => candidate === entry.reason);
    if (!reason || typeof entry.dispute_id !== 'string') return [];
    const kind = FOLLOW_UP_ITEM_KINDS.find((candidate) => candidate === entry.item_kind);
    const missing = reason === 'bureau_letter_refused' ? FOLLOW_UP_MISSING_FACTS.find((candidate) => candidate === entry.missing) : undefined;
    return [{ dispute_id: entry.dispute_id, reason, ...(kind ? { item_kind: kind } : {}), ...(missing ? { missing } : {}) }];
  });
  return { total: items.length, items: items.slice(0, LIMIT) };
}
