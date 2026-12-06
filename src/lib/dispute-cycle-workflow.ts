import { selectionEntrySchema } from '@/lib/next-round';

export function evaluateDisputeCycleDraft(params: { itemSelection: unknown[] }) {
  if (params.itemSelection.length === 0) {
    return {
      allowed: false,
      code: 'DISPUTE_CYCLE_ITEM_SELECTION_REQUIRED',
      reason: 'Dispute Cycle drafts require at least one selected item',
    };
  }

  if (params.itemSelection.some((entry) => !selectionEntrySchema.safeParse(entry).success)) {
    return {
      allowed: false,
      code: 'DISPUTE_CYCLE_ITEM_SELECTION_INVALID',
      reason: 'A selected item is missing its bureaus or reason',
    };
  }

  return {
    allowed: true,
    code: null,
    reason: null,
  };
}
