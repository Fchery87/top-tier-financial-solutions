import { describe, expect, it } from 'vitest';
import { planCyclePrefill } from '../cyclePrefill';
import { itemAppearsOnBureau, type NegativeItem } from '../../types';
import type { PrefillCycle } from '../../hooks/useWizardInitialLoad';

const negative = (id: string, overrides: Partial<NegativeItem> = {}): NegativeItem => ({
  id, creditor_name: `Creditor ${id}`, original_creditor: null, item_type: 'collection', amount: 100, date_reported: null,
  bureau: null, on_transunion: true, on_experian: true, on_equifax: false, risk_severity: 'medium', recommended_action: null,
  ...overrides,
});
const cycle = (items: PrefillCycle['items']): PrefillCycle => ({ id: 'cycle-1', status: 'draft', clientId: 'c-1', cycleNumber: 2, items });
const roundEntry = (negativeItemId: string, bureaus: string[], evidenceDocumentIds: string[] = []) => ({
  negativeItemId, bureaus, reasonCode: 'not_mine', reasonText: `Reason for ${negativeItemId}`, evidenceDocumentIds,
});

describe('planCyclePrefill', () => {
  it('selects each round item with its reason, the union of bureaus and the union of evidence', () => {
    const plan = planCyclePrefill(
      cycle([roundEntry('n-1', ['experian'], ['doc-1']), roundEntry('n-2', ['transunion', 'experian'], ['doc-1', 'doc-2'])]),
      [negative('n-1'), negative('n-2'), negative('n-3')],
      itemAppearsOnBureau,
    );
    expect(plan).toEqual({
      selectedItems: ['n-1', 'n-2'],
      selectedPersonalItems: [],
      selectedInquiryItems: [],
      itemBureaus: { 'n-1': ['experian'], 'n-2': ['transunion', 'experian'] },
      selectedBureaus: ['transunion', 'experian'],
      selectedEvidenceIds: ['doc-1', 'doc-2'],
      reasons: [
        { itemId: 'n-1', reasonCode: 'not_mine', reasonText: 'Reason for n-1' },
        { itemId: 'n-2', reasonCode: 'not_mine', reasonText: 'Reason for n-2' },
      ],
      notices: [],
    });
  });

  it('drops a bureau the item is no longer reported by, and says so', () => {
    const plan = planCyclePrefill(cycle([roundEntry('n-1', ['transunion', 'experian'])]), [negative('n-1', { on_experian: false })], itemAppearsOnBureau);
    expect(plan.itemBureaus).toEqual({ 'n-1': ['transunion'] });
    expect(plan.selectedBureaus).toEqual(['transunion']);
    expect(plan.notices).toEqual(['Creditor n-1 is no longer reported by Experian, so no Experian letter will be generated for it.']);
  });

  it('leaves out an item no bureau reports any more', () => {
    const plan = planCyclePrefill(cycle([roundEntry('n-1', ['experian'], ['doc-9'])]), [negative('n-1', { on_experian: false })], itemAppearsOnBureau);
    expect(plan.selectedItems).toEqual([]);
    expect(plan.selectedEvidenceIds).toEqual([]);
    expect(plan.notices).toHaveLength(1);
  });

  it('leaves out an item marked not disputing, and an item no longer on file', () => {
    const plan = planCyclePrefill(
      cycle([roundEntry('n-1', ['experian']), roundEntry('gone', ['experian'])]),
      [negative('n-1', { disposition: 'not_disputing' })],
      itemAppearsOnBureau,
    );
    expect(plan.selectedItems).toEqual([]);
    expect(plan.notices).toEqual([
      'Creditor n-1 is marked not disputing and was left out.',
      'A round list item is no longer on the client\'s file and was left out.',
    ]);
  });
});

describe('planCyclePrefill entries that get no letter', () => {
  const agency = (bureau: string) => ({ ...roundEntry('', [bureau]), itemKind: 'secondary_bureau' as const });
  const inquiry = (id: string, bureaus: string[]) => ({ ...roundEntry(id, bureaus), itemKind: 'inquiry' as const, itemId: id });
  const inquiryItem = (id: string, bureau: string) => ({ id, creditor_name: `Lender ${id}`, bureau }) as never;

  it('says an agency in a mixed round list gets no letter, and does not preselect it', () => {
    const plan = planCyclePrefill(cycle([roundEntry('n-1', ['experian']), agency('ars')]), [negative('n-1')], itemAppearsOnBureau);
    expect(plan.selectedBureaus).toEqual(['experian']);
    expect(plan.notices).toHaveLength(1);
    expect(plan.notices[0]).toMatch(/ARS.*no .*letter will be generated/i);
  });

  it('records round inquiries so their letters carry the cycle', () => {
    const plan = planCyclePrefill(cycle([inquiry('iq-1', ['experian'])]), [], itemAppearsOnBureau, [], [inquiryItem('iq-1', 'experian')]);
    expect(plan.itemBureaus).toEqual({ 'iq-1': ['experian'] });
    expect(plan.notices).toEqual([]);
  });

  it('says an inquiry reported by no selected bureau gets no letter', () => {
    const plan = planCyclePrefill(cycle([inquiry('iq-1', ['experian'])]), [], itemAppearsOnBureau, [], [inquiryItem('iq-1', 'equifax')]);
    expect(plan.notices).toHaveLength(1);
    expect(plan.notices[0]).toMatch(/Lender iq-1.*no letter will be generated/);
  });
});
