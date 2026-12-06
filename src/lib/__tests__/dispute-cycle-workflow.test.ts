import { describe, expect, it } from 'vitest';
import { evaluateDisputeCycleDraft } from '@/lib/dispute-cycle-workflow';

const entry = {
  negativeItemId: 'item-1',
  bureaus: ['experian'],
  reasonCode: 'not_mine',
  reasonText: 'Not my account',
  evidenceDocumentIds: [],
  addedById: 'staff-1',
  addedAt: '2026-01-01T00:00:00.000Z',
};

describe('evaluateDisputeCycleDraft', () => {
  it('requires item selection before creating a Dispute Cycle draft', () => {
    expect(evaluateDisputeCycleDraft({ itemSelection: [] })).toMatchObject({
      allowed: false,
      code: 'DISPUTE_CYCLE_ITEM_SELECTION_REQUIRED',
    });

    expect(evaluateDisputeCycleDraft({ itemSelection: [entry] })).toMatchObject({
      allowed: true,
      code: null,
    });
  });

  it('refuses a selection entry that is missing its bureaus or reason', () => {
    for (const invalid of ['item-1', { ...entry, bureaus: [] }, { ...entry, reasonText: '' }, { ...entry, bureaus: ['innovis'] }]) {
      expect(evaluateDisputeCycleDraft({ itemSelection: [entry, invalid] })).toEqual({
        allowed: false,
        code: 'DISPUTE_CYCLE_ITEM_SELECTION_INVALID',
        reason: 'A selected item is missing its bureaus or reason',
      });
    }
  });
});
