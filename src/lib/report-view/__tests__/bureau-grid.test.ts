import { describe, expect, it } from 'vitest';
import { buildBureauGrid, filterGrid, pageGrid, GRID_PAGE_SIZE, type GridFilters } from '@/lib/report-view/bureau-grid';
import { crossBureauFindingInput, timelineFindingInput } from '@/lib/report-view/bureau-grid-model';
import { gridInput, accountRow, negativeRow, correction } from './bureau-grid-fixtures';

const none: GridFilters = { negatives: false, differences: false, disputed: false, notDisputing: false, inNextRound: false, search: '' };

describe('buildBureauGrid', () => {
  it('groups one account across three bureaus into one row', () => {
    const grid = buildBureauGrid(gridInput({
      accounts: [
        accountRow({ id: 'a-tu', bureau: 'transunion', accountNumber: '****1234', dateOpened: '2020-03-01' }),
        accountRow({ id: 'a-ex', bureau: 'experian', accountNumber: '****1234', dateOpened: '2020-03-01' }),
        accountRow({ id: 'a-eq', bureau: 'equifax', accountNumber: '****1234', dateOpened: '2020-03-01' }),
      ],
    }));
    expect(grid.accounts).toHaveLength(1);
    expect(Object.keys(grid.accounts[0].bureaus).sort()).toEqual(['equifax', 'experian', 'transunion']);
    expect(grid.accounts[0].key).toBe('a-eq|a-ex|a-tu');
  });

  it('keeps rows the grouping cannot place as single-bureau accounts', () => {
    const grid = buildBureauGrid(gridInput({
      accounts: [accountRow({ id: 'a-tu', bureau: 'transunion', accountNumber: null, dateOpened: null, creditorName: 'Mystery Bank' })],
    }));
    expect(grid.accounts).toHaveLength(1);
    expect(grid.accounts[0].bureaus.transunion?.rowId).toBe('a-tu');
  });

  it('keeps a row with no known bureau, in the unknown-bureau cell', () => {
    const grid = buildBureauGrid(gridInput({ accounts: [accountRow({ id: 'a-x', bureau: null })] }));
    expect(grid.accounts).toHaveLength(1);
    expect(grid.accounts[0].bureaus).toEqual({});
    expect(grid.accounts[0].unknownBureau?.rowId).toBe('a-x');
  });

  it('lists fields that differ across bureaus', () => {
    const grid = buildBureauGrid(gridInput({
      accounts: [
        accountRow({ id: 'a-tu', bureau: 'transunion', balance: 1200, accountStatus: 'collection' }),
        accountRow({ id: 'a-ex', bureau: 'experian', balance: 1500, accountStatus: 'collection' }),
      ],
    }));
    expect(grid.accounts[0].mismatchFields).toEqual(['balance']);
  });

  it('ignores a value one bureau does not report when listing differences', () => {
    const grid = buildBureauGrid(gridInput({
      accounts: [
        accountRow({ id: 'a-tu', bureau: 'transunion', pastDueAmount: 300, accountStatus: 'Collection' }),
        accountRow({ id: 'a-ex', bureau: 'experian', pastDueAmount: null, accountStatus: 'collection' }),
      ],
    }));
    expect(grid.accounts[0].mismatchFields).toEqual([]);
  });

  it('shows corrected values and marks them, keeping the original in corrections', () => {
    const grid = buildBureauGrid(gridInput({
      accounts: [accountRow({ id: 'a-tu', bureau: 'transunion', creditorName: 'MIDLND' })],
      corrections: [correction({ targetKind: 'credit_account', targetId: 'a-tu', field: 'creditor_name', originalValue: 'MIDLND', correctedValue: 'Midland Funding' })],
      actorNames: { 'u-1': 'Dana Staff' },
    }));
    const row = grid.accounts[0];
    expect(row.creditorName).toBe('Midland Funding');
    expect(row.bureaus.transunion?.corrected).toEqual(['creditor_name']);
    expect(row.corrections[0]).toMatchObject({ field: 'creditor_name', original: 'MIDLND', corrected: 'Midland Funding' });
    expect(row.corrections[0]).toMatchObject({ targetKind: 'credit_account', targetId: 'a-tu', by: 'Dana Staff', at: '2026-12-01T00:00:00.000Z', reason: 'Parser misread' });
  });

  it('groups on original values, so a corrected account number never moves a row', () => {
    const grid = buildBureauGrid(gridInput({
      accounts: [accountRow({ id: 'a-tu', bureau: 'transunion' }), accountRow({ id: 'a-ex', bureau: 'experian' })],
      corrections: [correction({ targetKind: 'credit_account', targetId: 'a-tu', field: 'account_number', originalValue: '****1234', correctedValue: '****9999' })],
    }));
    expect(grid.accounts).toHaveLength(1);
    expect(grid.accounts[0].bureaus.transunion?.accountNumberMasked).toBe('****9999');
  });

  it('treats a reverted correction and a superseded one as no correction', () => {
    const grid = buildBureauGrid(gridInput({
      accounts: [accountRow({ id: 'a-tu', bureau: 'transunion', balance: 1200 })],
      corrections: [
        correction({ id: 'k-old', targetId: 'a-tu', field: 'balance', originalValue: '1200', correctedValue: '900', supersededAt: new Date('2026-12-02T00:00:00Z') }),
        correction({ id: 'k-new', targetId: 'a-tu', field: 'balance', originalValue: '1200', correctedValue: '1200', createdAt: new Date('2026-12-02T00:00:00Z') }),
      ],
    }));
    expect(grid.accounts[0].bureaus.transunion?.balanceCents).toBe(1200);
    expect(grid.accounts[0].bureaus.transunion?.corrected).toEqual([]);
    expect(grid.accounts[0].corrections).toEqual([]);
  });

  it('gives each cell its effective values for every correctable field and its own payment history', () => {
    const grid = buildBureauGrid(gridInput({
      accounts: [accountRow({
        id: 'a-tu', bureau: 'transunion', balance: 1200, dateOfFirstDelinquency: '2021-05-01',
        paymentHistoryGrid: JSON.stringify({ transunion: { '2024-01': '30' }, experian: { '2024-01': 'OK' } }),
      })],
      corrections: [correction({ targetId: 'a-tu', field: 'balance', originalValue: '1200', correctedValue: '900' })],
    }));
    const cell = grid.accounts[0].bureaus.transunion;
    expect(cell?.values).toEqual({
      creditor_name: 'Midland', original_creditor: null, account_number: '****1234', balance: '900',
      date_opened: '2020-03-01', date_of_first_delinquency: '2021-05-01',
    });
    expect(cell).toMatchObject({ balanceCents: 900, dateOpened: '2020-03-01', dateOfFirstDelinquency: '2021-05-01', paymentHistory: { '2024-01': '30' } });
  });

  it('never carries a full account number in the grid result', () => {
    const full = '5500123456789876';
    const grid = buildBureauGrid(gridInput({
      accounts: [accountRow({ id: 'a-tu', bureau: 'transunion', accountNumber: full })],
      corrections: [correction({ targetKind: 'credit_account', targetId: 'a-tu', field: 'account_number', originalValue: full, correctedValue: '4111222233334444' })],
    }));
    const text = JSON.stringify(grid);
    expect(text).not.toContain(full);
    expect(text).not.toContain('4111222233334444');
    expect(grid.accounts[0].bureaus.transunion?.values.account_number).toBe('****4444');
    expect(grid.accounts[0].bureaus.transunion?.accountNumberMasked).toBe('****4444');
  });

  it('shows no payment history when the stored grid is not valid JSON', () => {
    const grid = buildBureauGrid(gridInput({ accounts: [accountRow({ id: 'a-tu', paymentHistoryGrid: '{oops' })] }));
    expect(grid.accounts[0].bureaus.transunion?.paymentHistory).toBeNull();
  });

  it('attaches negative items, disputes and next-round entries, and summarises', () => {
    const grid = buildBureauGrid(gridInput({
      accounts: [accountRow({ id: 'a-tu', bureau: 'transunion' }), accountRow({ id: 'a-ex', bureau: 'experian' })],
      negativeItems: [negativeRow({ id: 'n-1', creditAccountId: 'a-tu', onTransunion: true, onExperian: true })],
      disputes: [{ id: 'd-1', negativeItemId: 'n-1', bureau: 'transunion', round: 1, status: 'responded', outcome: 'deleted' }],
      nextRound: [{ negativeItemId: 'n-1', bureaus: ['experian'] }],
    }));
    const row = grid.accounts[0];
    expect(row.negativeItems).toEqual([expect.objectContaining({ id: 'n-1', bureaus: ['transunion', 'experian'], disposition: 'disputable', source: 'parsed' })]);
    expect(row.disputes).toHaveLength(1);
    expect(row.disputes[0]).toMatchObject({ negativeItemId: 'n-1', round: 1, outcome: 'deleted' });
    expect(row.inNextRound).toEqual([{ negativeItemId: 'n-1', bureaus: ['experian'] }]);
    expect(grid.summary).toEqual({ negativesByBureau: { transunion: 1, experian: 1, equifax: 0 }, disputed: 1, deleted: 1, inNextRound: 1 });
  });

  it('reads negative item bureaus, type and values from corrections, and carries the suggested reason', () => {
    const grid = buildBureauGrid(gridInput({
      accounts: [accountRow({ id: 'a-tu' })],
      negativeItems: [negativeRow({ id: 'n-1', creditAccountId: 'a-tu', onTransunion: true, amount: 500 })],
      corrections: [
        correction({ id: 'k-1', targetKind: 'negative_item', targetId: 'n-1', field: 'on_equifax', originalValue: 'false', correctedValue: 'true' }),
        correction({ id: 'k-2', targetKind: 'negative_item', targetId: 'n-1', field: 'item_type', originalValue: 'collection', correctedValue: 'charge_off' }),
      ],
      suggestedReasonCodes: { 'n-1': 'not_mine' },
    }));
    const [item] = grid.accounts[0].negativeItems;
    expect(item).toMatchObject({ itemType: 'charge_off', bureaus: ['transunion', 'equifax'], suggestedReasonCode: 'not_mine' });
    expect(item.corrected.sort()).toEqual(['item_type', 'on_equifax']);
    expect(item.values).toMatchObject({ balance: '500', item_type: 'charge_off', on_transunion: 'true', on_experian: 'false', on_equifax: 'true' });
    expect(grid.summary.negativesByBureau).toEqual({ transunion: 1, experian: 0, equifax: 1 });
    expect(grid.accounts[0].corrections.map((entry) => entry.targetId)).toEqual(['n-1', 'n-1']);
  });

  it('counts not-disputing items in the per-bureau totals', () => {
    const grid = buildBureauGrid(gridInput({
      negativeItems: [
        negativeRow({ id: 'n-1', onExperian: true }),
        negativeRow({ id: 'n-2', onExperian: true, disposition: 'not_disputing' }),
      ],
    }));
    expect(grid.summary.negativesByBureau.experian).toBe(2);
  });

  it('shows a manual item without a linked account as its own row', () => {
    const grid = buildBureauGrid(gridInput({
      negativeItems: [negativeRow({ id: 'n-m', creditAccountId: null, source: 'manual', creditorName: 'Portfolio Recovery', onExperian: true })],
    }));
    expect(grid.accounts).toHaveLength(1);
    expect(grid.accounts[0].creditorName).toBe('Portfolio Recovery');
    expect(grid.accounts[0].negativeItems[0].source).toBe('manual');
    expect(grid.accounts[0].bureaus).toEqual({});
  });

  it('attaches findings by account id, objective first, and deletion charges by item', () => {
    const grid = buildBureauGrid(gridInput({
      accounts: [accountRow({ id: 'a-tu' }), accountRow({ id: 'a-ex', bureau: 'experian' }), accountRow({ id: 'b', accountNumber: '****5555' })],
      negativeItems: [negativeRow({ id: 'n-1', creditAccountId: 'a-ex', onExperian: true })],
      timelineFindings: [{ accountIds: ['old-tu', 'a-tu'], kind: 'reaged', tier: 'interpretive', bureau: 'transunion', text: 'Re-aged' }],
      crossBureauFindings: [{ accountIds: ['a-tu', 'a-ex'], kind: 'cross_bureau_balance', tier: 'objective', bureau: null, text: 'Balance differs' }],
      deletionCharges: [{ id: 'dc-1', negativeItemId: 'n-1', bureau: 'experian', status: 'verified', amountCents: 5000 }],
    }));
    const [grouped, single] = grid.accounts;
    expect(grouped.findings.map((finding) => finding.text)).toEqual(['Balance differs', 'Re-aged']);
    expect(grouped.deletionCharges).toEqual([{ id: 'dc-1', bureau: 'experian', status: 'verified', amountCents: 5000 }]);
    expect(single.findings).toEqual([]);
    expect(single.deletionCharges).toEqual([]);
  });

  it('drops disputes and next-round entries for items not on this report', () => {
    const grid = buildBureauGrid(gridInput({
      accounts: [accountRow({ id: 'a-tu' })],
      disputes: [{ id: 'd-x', negativeItemId: 'elsewhere', bureau: 'transunion', round: 2, status: 'sent', outcome: null }],
      nextRound: [{ negativeItemId: 'elsewhere', bureaus: ['transunion'] }],
    }));
    expect(grid.accounts[0].disputes).toEqual([]);
    expect(grid.summary).toMatchObject({ disputed: 0, inNextRound: 0 });
  });
});

describe('finding adapters', () => {
  it('builds display text for a cross-bureau finding from its field and values', () => {
    expect(crossBureauFindingInput({
      field: 'balance', tier: 'objective', accountIds: ['a', 'b'],
      values: { transunion: '$12.00', experian: '$15.00' }, letterText: {},
    })).toEqual({
      accountIds: ['a', 'b'], kind: 'cross_bureau_balance', tier: 'objective', bureau: null,
      text: 'The balance differs across bureaus: TransUnion reports $12.00; Experian reports $15.00.',
    });
  });

  it('keeps a timeline finding as it is', () => {
    expect(timelineFindingInput({ kind: 'reaged', tier: 'interpretive', bureau: 'equifax', creditorName: 'X', accountIds: ['a'], text: 'Re-aged' }))
      .toEqual({ accountIds: ['a'], kind: 'reaged', tier: 'interpretive', bureau: 'equifax', text: 'Re-aged' });
  });
});

describe('filterGrid', () => {
  it('filters by search and flags', () => {
    const grid = buildBureauGrid(gridInput({
      accounts: [accountRow({ id: 'a', bureau: 'transunion', creditorName: 'Capital One' }), accountRow({ id: 'b', bureau: 'transunion', creditorName: 'Midland', accountNumber: '****5555' })],
      negativeItems: [negativeRow({ id: 'n', creditAccountId: 'b', onTransunion: true })],
    }));
    expect(filterGrid(grid.accounts, { ...none, search: 'capital' }).map((a) => a.creditorName)).toEqual(['Capital One']);
    expect(filterGrid(grid.accounts, { ...none, negatives: true }).map((a) => a.creditorName)).toEqual(['Midland']);
  });

  it('matches the last four digits of an account number and applies active flags together', () => {
    const grid = buildBureauGrid(gridInput({
      accounts: [
        accountRow({ id: 'a', creditorName: 'Capital One', accountNumber: '4111XXXX5555' }),
        accountRow({ id: 'b', creditorName: 'Midland', accountNumber: '****7777', dateOpened: '2019-01-01' }),
      ],
      negativeItems: [
        negativeRow({ id: 'n-a', creditAccountId: 'a', onTransunion: true, disposition: 'not_disputing' }),
        negativeRow({ id: 'n-b', creditAccountId: 'b', onTransunion: true }),
      ],
      disputes: [{ id: 'd', negativeItemId: 'n-b', bureau: 'transunion', round: 1, status: 'sent', outcome: null }],
      nextRound: [{ negativeItemId: 'n-b', bureaus: ['transunion'] }],
    }));
    expect(filterGrid(grid.accounts, { ...none, search: '5555' }).map((a) => a.creditorName)).toEqual(['Capital One']);
    expect(filterGrid(grid.accounts, { ...none, search: '4111' })).toEqual([]);
    expect(filterGrid(grid.accounts, { ...none, notDisputing: true }).map((a) => a.creditorName)).toEqual(['Capital One']);
    expect(filterGrid(grid.accounts, { ...none, disputed: true, inNextRound: true }).map((a) => a.creditorName)).toEqual(['Midland']);
    expect(filterGrid(grid.accounts, { ...none, disputed: true, notDisputing: true })).toEqual([]);
    expect(filterGrid(grid.accounts, { ...none, differences: true })).toEqual([]);
  });
});

describe('pageGrid', () => {
  it('shows 60 rows a page and counts what is left', () => {
    const rows = Array.from({ length: 130 }, (_, index) => index);
    expect(GRID_PAGE_SIZE).toBe(60);
    expect(pageGrid(rows, 1)).toEqual({ rows: rows.slice(0, 60), total: 130, remaining: 70 });
    expect(pageGrid(rows, 3)).toEqual({ rows, total: 130, remaining: 0 });
    expect(pageGrid(rows, 0).rows).toHaveLength(60);
  });
});
