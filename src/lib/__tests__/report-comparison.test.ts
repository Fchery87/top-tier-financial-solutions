import { describe, expect, it } from 'vitest';
import { comparisonGaps } from '@/lib/report-comparison-notes';
import { compareReportData, gridComparisonFor, reviewReportPulls, type ReportData } from '@/lib/report-comparison';

const report = (id: string, parserReviewStatus: string | null) => ({ id, parserReviewStatus, parseStatus: 'completed' }) as ReportData['report'];
const item = (id: string, creditorName: string, extra: Record<string, unknown> = {}) => ({
  id, creditorName, itemType: 'collection', bureau: 'transunion', amount: 1000, riskSeverity: null,
  experianStatus: null, equifaxStatus: null, transunionStatus: 'open', ...extra,
}) as unknown as ReportData['negativeItems'][number];
const account = (id: string, creditorName: string, balance: number | null = 1000) =>
  ({ id, creditorName, accountType: 'collection', balance }) as unknown as ReportData['accounts'][number];

const older = (review: string | null = 'approved'): ReportData => ({
  report: report('old', review),
  negativeItems: [item('o1', 'Midland'), item('o2', 'Portfolio'), item('o3', 'Capital One')],
  accounts: [account('oa1', 'Midland'), account('oa2', 'Portfolio')],
});
const newer = (review: string | null = 'approved'): ReportData => ({
  report: report('new', review),
  negativeItems: [item('n2', 'Portfolio', { amount: 2000 }), item('n3', ' capital one '), item('n4', 'LVNV')],
  accounts: [account('na2', 'PORTFOLIO', 3000), account('na3', 'LVNV', null)],
});

describe('compareReportData', () => {
  it('compares standalone items when both pulls have bureau evidence without accounts', () => {
    const standalone = (name: string): ReportData => ({ report: { ...report(name, 'approved'), bureau: 'transunion' }, accounts: [], negativeItems: [item(name, name)] });
    const result = compareReportData(standalone('Midland'), standalone('LVNV'));
    expect(result.items_removed).toMatchObject([{ id: 'Midland' }]);
    expect(result.items_added).toMatchObject([{ id: 'LVNV' }]);
  });

  it('does not infer presence after staff clears the last bureau flag', () => {
    const next = newer();
    next.negativeItems[1] = item('n3', 'Capital One', { onTransunion: false, correctedFields: ['on_transunion'] });
    expect(compareReportData(older(), next).items_removed.map(i => i.id)).toContain('o3');
  });

  it('counts an item once however many bureaus list it', () => {
    const everywhere = { onTransunion: true, onExperian: true, onEquifax: true };
    const combined = (id: string, items: ReportData['negativeItems']): ReportData => ({ report: { ...report(id, 'approved'), bureau: 'combined' }, accounts: [], negativeItems: items });
    const pair = (name: string) => [item(`${name}1`, 'Midland', everywhere), item(`${name}2`, 'Midland', everywhere)];
    expect(compareReportData(combined('old', pair('o')), combined('new', pair('n'))).ambiguous_items).toBe(2);
  });

  it('counts items and accounts that read the same instead of dropping them silently', () => {
    const tu = (id: string, items: ReportData['negativeItems'], accounts: ReportData['accounts'] = []): ReportData => ({ report: { ...report(id, 'approved'), bureau: 'transunion' }, accounts, negativeItems: items });
    const two = [item('o1', 'Midland', { onTransunion: true }), item('o2', 'Midland', { onTransunion: true })];
    const other = item('x', 'LVNV', { onTransunion: true });
    const result = compareReportData(tu('old', [...two, other], [account('a1', 'Midland'), account('a2', 'Midland')]), tu('new', [{ ...other, id: 'y' }]));
    expect(result).toMatchObject({ items_removed: [], ambiguous_items: 2, ambiguous_accounts: 2 });
    expect(comparisonGaps({ coverageUnknown: [], unplacedItems: 0, ambiguousItems: 2, ambiguousAccounts: 0 })).toEqual([expect.stringMatching(/^2 negative items could not be told apart/)]);
  });

  describe('an account number that cannot be read', () => {
    const opened = new Date('2021-03-01T00:00:00Z');
    const acct = (id: string, accountNumber: string | null, o: Record<string, unknown> = {}) => ({ ...account(id, 'Midland'), bureau: 'transunion', tradelineKey: null, accountNumber, dateOpened: opened, ...o }) as ReportData['accounts'][number];
    const pull = (id: string, accounts: ReportData['accounts']): ReportData => ({
      report: { ...report(id, 'approved'), bureau: 'transunion' }, accounts, negativeItems: accounts.map(row => item(`i-${row.id}`, row.creditorName, { creditAccountId: row.id, onTransunion: true })),
    });
    const none = { items_removed: [], items_added: [], accounts_removed: [], accounts_added: [] };
    const bad = '[decryption-failed]';

    it.each([
      ['newly unreadable', 'XXXX4444', bad],
      ['readable again', bad, 'XXXX4444'],
      ['unreadable in both, so not known to be one account', bad, bad],
    ])('claims no change when it is %s, and says so', (_label, before, after) => {
      const [a, b] = [pull('old', [acct('a', before, { balance: 1000 })]), pull('new', [acct('b', after, { balance: 2000 })])];
      expect(compareReportData(a, b)).toMatchObject({ ...none, ambiguous_items: 1, ambiguous_accounts: 1 });
      expect(gridComparisonFor(a, b)).toMatchObject({ newCount: 0, removedCount: 0, changedCount: 0, newAccountRowIds: [], ambiguousItems: 1, ambiguousAccounts: 1 });
    });

    it('still compares accounts of another month', () => {
      const other = { dateOpened: new Date('2015-06-01T00:00:00Z'), creditorName: 'LVNV' };
      const result = compareReportData(pull('old', [acct('a', bad), acct('x', 'XXXX9999', other)]), pull('new', [acct('b', bad)]));
      expect(result).toMatchObject({ items_removed: [{ id: 'i-x' }], items_added: [], accounts_removed: ['lvnv|collection|transunion'], ambiguous_items: 1, ambiguous_accounts: 1 });
    });

    describe('in a combined report', () => {
      const combined = (id: string, accounts: ReportData['accounts'], items: ReportData['negativeItems']): ReportData => ({ report: { ...report(id, 'approved'), bureau: 'combined' }, accounts, negativeItems: items });
      const ex = (id: string, number: string) => acct(id, number, { bureau: 'experian' });

      it('still compares readable rows of the same month at another bureau', () => {
        const side = (id: string, experian: string, amount: number) => combined(id, [acct(`${id}-tu`, 'XXXX4444'), ex(`${id}-ex`, experian)],
          [item(`${id}-i`, 'Midland', { creditAccountId: `${id}-tu`, onTransunion: true, amount })]);
        expect(gridComparisonFor(side('old', bad, 1000), side('new', 'XXXX5555', 2000))).toMatchObject({ changedCount: 1, newCount: 0, removedCount: 0, newAccountRowIds: [], ambiguousItems: 0, ambiguousAccounts: 1 });
      });

      it('claims no change for an item that stands on an unreadable row of another bureau', () => {
        const side = (id: string, number: string) => combined(id, [acct(`${id}-tu`, number), ex(`${id}-ex`, 'XXXX5555')],
          [item(`${id}-i`, 'Midland', { creditAccountId: `${id}-tu`, onTransunion: true, onExperian: true })]);
        expect(compareReportData(side('old', bad), side('new', 'XXXX4444'))).toMatchObject({ ...none, ambiguous_items: 1 });
      });

      it("still compares a bureau's own readable accounts when only an item there stands on an unreadable row", () => {
        const side = (id: string, extra: ReportData['accounts']) => combined(id, [acct(`${id}-tu`, bad), acct(`${id}-other`, 'XXXX7777', { bureau: 'experian', dateOpened: new Date('2015-01-01') }), ...extra],
          [item(`${id}-i`, 'Midland', { creditAccountId: `${id}-tu`, onExperian: true })]);
        const [withIt, without] = [(id: string) => side(id, [ex(`${id}-ex`, 'XXXX5555')]), (id: string) => side(id, [])];

        const removed = compareReportData(withIt('old'), without('new'));
        expect(removed.accounts_removed).toHaveLength(1);
        expect(removed).toMatchObject({ accounts_added: [], items_removed_count: 0, items_added_count: 0, ambiguous_items: 1, ambiguous_accounts: 1 });
        expect(gridComparisonFor(without('old'), withIt('new'))).toMatchObject({ newAccountRowIds: ['new-ex'], newCount: 0, removedCount: 0, ambiguousItems: 1 });
      });
    });

    it('gives no total debt change when a debt could be counted twice, but keeps the bureau totals', () => {
      const change = (o: object) => compareReportData(pull('old', [acct('a', 'XXXX4444')]), pull('new', [acct('b', bad, { balance: 2000, ...o })]));
      expect(change({})).toMatchObject({ debt_change: null, debt_change_by_bureau: { transunion: 1000 } });
      expect(change({ tradelineKey: 'new:1' }).debt_change).toBe(1000);
    });

    it('goes by creditor when no month opened is shown', () => {
      const undated = { dateOpened: null };
      expect(compareReportData(pull('old', [acct('a', '1234', undated)]), pull('new', [acct('b', bad, undated)]))).toMatchObject({ ...none, ambiguous_accounts: 1 });
    });
  });

  it('names the bureau of an item the report does not cover, and counts no change for it', () => {
    const tu = (id: string, items: ReportData['negativeItems']): ReportData => ({ report: { ...report(id, 'approved'), bureau: 'transunion' }, accounts: [], negativeItems: items });
    const kept = item('o1', 'Midland', { onTransunion: true });
    const added = item('n2', 'LVNV', { bureau: null, onExperian: true });
    const after = tu('new', [{ ...kept, id: 'n1' }, added]);
    expect(compareReportData(tu('old', [kept]), after)).toMatchObject({ items_added: [], items_removed: [], coverage_unknown: ['experian'] });
    expect(compareReportData(after, tu('old', [kept]))).toMatchObject({ items_removed: [], coverage_unknown: ['experian'] });
    expect(compareReportData(tu('old', [kept]), tu('new', [{ ...kept, id: 'n1' }])).coverage_unknown).toEqual([]);
  });

  it('says coverage is unknown when staff clear the last flag on a report with no accounts', () => {
    const single = (id: string, items: ReportData['negativeItems']): ReportData => ({ report: { ...report(id, 'approved'), bureau: 'transunion' }, accounts: [], negativeItems: items });
    const before = single('old', [item('o1', 'Midland', { onTransunion: true })]);
    const cleared = single('new', [item('n1', 'Midland', { onTransunion: false, correctedFields: ['on_transunion'] })]);
    expect(compareReportData(before, cleared)).toMatchObject({ items_removed: [], coverage_unknown: ['transunion'] });
    expect(gridComparisonFor(before, cleared)).toMatchObject({ removedCount: 0, coverageUnknown: ['transunion'] });
    // An empty parse is not a removal either, and a report for another bureau is said to be left out.
    expect(compareReportData(before, single('empty', []))).toMatchObject({ items_removed: [], coverage_unknown: ['transunion'] });
    expect(compareReportData(before, { ...cleared, report: { ...cleared.report, bureau: 'experian' } }).coverage_unknown).toEqual(['transunion']);
    // An item that names no bureau is counted, never dropped in silence.
    expect(compareReportData(before, single('new', [item('n1', 'Midland', { onTransunion: true }), item('n2', 'LVNV', { bureau: null })])).unplaced_items).toBe(1);
  });

  const pull = (id: string, balance: number, experian: boolean): ReportData => ({
    report: { ...report(id, 'approved'), bureau: 'combined', parseStatus: 'completed' },
    accounts: ['transunion', 'experian', 'equifax'].map(bureau => ({
      ...account(`${id}-${bureau}`, 'Bank', balance), bureau, accountNumber: '***1234',
      dateOpened: new Date('2020-03-01'), tradelineKey: `${id}:0`,
    })),
    negativeItems: [item(id, 'Bank', { bureau: 'combined', creditAccountId: `${id}-transunion`, onTransunion: true, onExperian: experian })],
  });

  it('detects an Experian-only removal and counts three views of one balance once', () => {
    const result = compareReportData(pull('old', 100, true), pull('new', 70, false));
    expect(result.items_removed).toMatchObject([{ id: 'old', bureau: 'experian' }]);
    expect(result.debt_change).toBe(-30);
    expect(result).toMatchObject({ debt_change_by_bureau: { experian: -30, transunion: -30, equifax: -30 } });
    expect(result.accounts_added).toEqual([]);
  });

  it('does not claim a deletion when the next pull lacks coverage of the bureau', () => {
    const next = pull('new', 100, false);
    next.accounts = next.accounts.filter(a => a.bureau !== 'experian');
    expect(compareReportData(pull('old', 100, true), next).items_removed).toEqual([]);
    expect(compareReportData(pull('old', 100, true), { report: report('empty', 'approved'), accounts: [], negativeItems: [] }).items_removed).toEqual([]);
  });

  it('distinguishes two same-creditor accounts across pulls without exposing the digits', () => {
    const old = pull('old', 100, false);
    old.accounts.push({ ...old.accounts[0], id: 'second', tradelineKey: 'old:1', accountNumber: '****9876' });
    old.negativeItems.push({ ...old.negativeItems[0], id: 'second-item', creditAccountId: 'second' });
    const result = compareReportData(old, pull('new', 100, false));
    expect(result.items_removed).toMatchObject([{ id: 'second-item', bureau: 'transunion' }]);
    expect(JSON.stringify(result)).not.toContain('9876');
  });
  it('lists removed and added items by creditor, type and bureau, and account key changes', () => {
    const result = compareReportData(older(), newer());
    expect(result.items_removed.map((entry) => entry.id)).toEqual(['o1']);
    expect(result.items_removed[0].risk_severity).toBe('medium');
    expect(result.items_added.map((entry) => entry.id)).toEqual(['n4']);
    expect(result.accounts_removed).toEqual(['midland|collection']);
    expect(result.accounts_added).toEqual(['lvnv|collection']);
    expect(result.debt_change).toBe(1000);
    expect(result.summary).toEqual({ is_improvement: false, net_items_removed: 0, has_wins: true });
  });
});

describe('reviewReportPulls', () => {
  it('refuses unless both pulls are parser-approved', () => {
    expect(reviewReportPulls(older('needs_review'), newer()).approved).toBe(false);
    expect(reviewReportPulls(older(), newer(null)).code).toBe('CREDIT_REPORT_PULL_REVIEW_REQUIRED');
    expect(reviewReportPulls({ negativeItems: [] }, newer()).approved).toBe(false);
    expect(reviewReportPulls(older(), newer()).approved).toBe(true);
  });
});

describe('gridComparisonFor', () => {
  it('returns review_required when the gate refuses', () => {
    expect(gridComparisonFor(older('rejected'), newer())).toEqual({ status: 'review_required', previousReportId: 'old' });
  });

  it('gives counts and the newer report ids to badge, not grid keys', () => {
    expect(gridComparisonFor(older(), newer())).toEqual({
      status: 'compared',
      previousReportId: 'old',
      newCount: 1,
      removedCount: 1,
      changedCount: 1,
      newItemIds: ['n4'],
      changedItemIds: ['n2'],
      newAccountRowIds: ['na3'],
      coverageUnknown: [],
      unplacedItems: 0, ambiguousItems: 0, ambiguousAccounts: 0,
    });
  });
});
