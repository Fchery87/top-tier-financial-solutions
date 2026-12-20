import { describe, expect, it } from 'vitest';
import { parseIdentityIQReport } from '@/lib/parsers/identityiq-parser';
import type { ParsedAccount } from '@/lib/parsers/pdf-parser';
import { getNegativeItemPresence } from '@/lib/credit-negative-item-bureau-presence';
import { detectReaging } from '@/lib/negative-item-detectors';
import { checkSingleTradeline } from '@/lib/single-tradeline-checks';
import { findCrossBureauMismatches, type CrossBureauRow } from '@/lib/cross-bureau-findings';
import { classifyDeletion, type MatchRow } from '@/lib/deletion-matching';
import { MULTI_ACCOUNT_REPORT, identityIqReport, tradeline } from './identityiq-fixture';

const report = parseIdentityIQReport(MULTI_ACCOUNT_REPORT);
const last4 = (account: { accountNumber?: string }) => account.accountNumber?.slice(-4);
const accountsFor = (suffix: string) => report.accounts.filter(account => last4(account) === suffix);
const accountOn = (suffix: string, bureau: string): ParsedAccount => {
  const found = accountsFor(suffix).find(account => account.bureau === bureau);
  if (!found) throw new Error(`no ${bureau} account ending ${suffix}`);
  return found;
};

describe('IdentityIQ multi-account creditors', () => {
  it('keeps every tradeline when creditors repeat, one row per reporting bureau', () => {
    expect(new Set(report.accounts.map(account => account.tradelineGroup)).size).toBe(5);
    expect(accountsFor('1111').map(a => a.bureau).sort()).toEqual(['equifax', 'experian', 'transunion']);
    expect(accountsFor('2222').map(a => a.bureau).sort()).toEqual(['equifax', 'experian', 'transunion']);
    expect(accountsFor('3333').map(a => a.bureau).sort()).toEqual(['experian', 'transunion']);
    expect(accountsFor('4444').map(a => a.bureau)).toEqual(['experian']);
    expect(accountsFor('5555').map(a => a.bureau).sort()).toEqual(['equifax', 'experian']);
    expect(report.accounts).toHaveLength(11);
  });

  it('gives the two Chase cards and the two Midland collections separate tradeline groups', () => {
    expect(accountOn('1111', 'transunion').tradelineGroup).not.toBe(accountOn('2222', 'transunion').tradelineGroup);
    expect(accountOn('3333', 'experian').tradelineGroup).not.toBe(accountOn('4444', 'experian').tradelineGroup);
  });

  it('counts tradelines, not creditor names, in the fallback summary', () => {
    expect(report.summary.totalAccounts).toBe(5);
  });
});

describe('IdentityIQ 4-column cells', () => {
  it('reads money as integer cents and dates as UTC from each bureau column', () => {
    const card = accountOn('1111', 'experian');
    expect(card.balance).toBe(123456);
    expect(card.creditLimit).toBe(500000);
    expect(card.highCredit).toBe(200000);
    expect(card.monthlyPayment).toBe(3500);
    expect(card.pastDueAmount).toBe(0);
    expect(card.dateOpened?.toISOString()).toBe('2019-03-15T00:00:00.000Z');
    expect(card.dateReported?.toISOString()).toBe('2024-03-30T00:00:00.000Z');
    expect(accountOn('1111', 'equifax').dateReported?.toISOString()).toBe('2024-03-28T00:00:00.000Z');
  });

  it('classifies "Closed - Charge Off" as charge_off and "Closed - Collection" as collection', () => {
    expect(accountOn('2222', 'transunion').accountStatus).toBe('charge_off');
    expect(accountOn('2222', 'experian').accountStatus).toBe('charge_off');
    expect(accountOn('3333', 'experian').accountStatus).toBe('collection');
  });

  it('reads per-bureau DOFD and removal dates from their own columns', () => {
    expect(accountOn('2222', 'transunion').dateOfFirstDelinquency?.toISOString()).toBe('2023-06-01T00:00:00.000Z');
    expect(accountOn('2222', 'experian').dateOfFirstDelinquency?.toISOString()).toBe('2023-01-01T00:00:00.000Z');
    expect(accountOn('2222', 'transunion').bureauStatedRemovalDate?.toISOString()).toBe('2030-06-01T00:00:00.000Z');
    expect(accountOn('2222', 'experian').bureauStatedRemovalDate?.toISOString()).toBe('2030-01-01T00:00:00.000Z');
    expect(accountOn('3333', 'transunion').dateOfFirstDelinquency?.toISOString()).toBe('2021-02-10T00:00:00.000Z');
    expect(accountOn('3333', 'experian').bureauStatedRemovalDate?.toISOString()).toBe('2028-03-01T00:00:00.000Z');
  });

  it('never fills a "--" or "N/A" cell from another bureau', () => {
    const equifax = accountOn('2222', 'equifax');
    expect(equifax.dateOfFirstDelinquency).toBeUndefined();
    expect(equifax.bureauStatedRemovalDate).toBeUndefined();
  });

  it('reads the original creditor and the clean creditor name', () => {
    const collection = accountOn('3333', 'transunion');
    expect(collection.creditorName).toBe('MIDLAND CREDIT MANAGEMENT');
    expect(collection.originalCreditor).toBe('COMENITY BANK');
    expect(accountOn('4444', 'experian').originalCreditor).toBe('SYNCHRONY BANK');
  });
});

describe('IdentityIQ payment history grid', () => {
  it('emits a bureau-keyed YYYY-MM grid with the codes from each bureau row', () => {
    const grid = accountOn('2222', 'transunion').paymentHistoryGrid?.transunion;
    expect(grid?.['2023-01']).toBe('60');
    expect(grid?.['2023-03']).toBe('CO');
    expect(grid?.['2023-05']).toBe('30');
    expect(grid?.['2024-03']).toBe('OK');
    expect(Object.keys(grid ?? {}).every(key => /^\d{4}-\d{2}$/.test(key))).toBe(true);
    expect(Object.keys(grid ?? {})).toHaveLength(18);
    expect(accountOn('2222', 'experian').paymentHistoryGrid?.experian?.['2023-01']).toBe('OK');
  });

  it('maps hstry-co cells to the COL collection code and leaves blank months out', () => {
    const grid = accountOn('3333', 'transunion').paymentHistoryGrid?.transunion;
    expect(grid).toEqual({ '2023-12': 'COL', '2024-01': 'COL', '2024-02': 'COL' });
  });

  it('omits the grid when the account has no payment history table', () => {
    expect(accountOn('4444', 'experian').paymentHistoryGrid).toBeUndefined();
  });

  it('never synthesizes an OK grid for a bureau whose row is blank', () => {
    const html = identityIqReport([
      tradeline('BLANK HISTORY BANK', [['Account #:', ['111', '-', '-']], ['Account Status:', ['Open', '-', '-']]], { newest: '2024-03', months: 3 }),
    ]);
    const [account] = parseIdentityIQReport(html).accounts;
    expect(account.paymentHistoryGrid).toBeUndefined();
  });

  it('feeds the month grid to re-aging, lates-after-charge-off and cross-bureau month checks', () => {
    const tu = accountOn('2222', 'transunion');
    const reaged = detectReaging([{
      id: 'n1', creditorName: tu.creditorName, itemType: 'charge_off', bureau: 'transunion',
      dateOfFirstDelinquency: tu.dateOfFirstDelinquency, paymentHistoryGrid: tu.paymentHistoryGrid?.transunion,
    }]);
    expect(reaged).toEqual([expect.objectContaining({ firstLateDate: '2023-01', monthsDifference: 5 })]);

    const single = checkSingleTradeline({
      accountStatus: tu.accountStatus, paymentStatus: tu.paymentStatus, paymentHistory: tu.paymentHistoryGrid?.transunion,
    });
    expect(single.map(finding => finding.code)).toContain('lates_after_chargeoff');

    const rows: CrossBureauRow[] = accountsFor('2222').map(account => ({
      id: account.bureau!, bureau: account.bureau!, tradelineKey: account.tradelineGroup!, creditorName: account.creditorName,
      accountNumber: account.accountNumber ?? null, dateOpened: account.dateOpened ?? null, dateReported: null,
      accountStatus: account.accountStatus ?? null, paymentStatus: account.paymentStatus ?? null, balance: account.balance ?? null,
      pastDueAmount: account.pastDueAmount ?? null, creditLimit: account.creditLimit ?? null, highCredit: account.highCredit ?? null,
      originalCreditor: null, dateOfFirstDelinquency: null, bureauStatedRemovalDate: null, dateOfLastPayment: null, remarks: null,
      paymentHistoryGrid: JSON.stringify(account.paymentHistoryGrid),
    }));
    const monthFinding = findCrossBureauMismatches(rows).find(finding => finding.field === 'payment_history');
    expect(monthFinding?.values).toMatchObject({ transunion: '60', experian: 'on time' });
  });
});

describe('IdentityIQ negative items and bureau presence', () => {
  it('emits one negative item per derogatory bureau per tradeline, with no duplicates', () => {
    const keys = report.negativeItems.map(item => `${item.accountNumber}|${item.bureau}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.sort()).toEqual([
      '426600******2222|equifax', '426600******2222|experian', '426600******2222|transunion',
      '517800******5555|experian',
      'MC1*****3333|experian', 'MC1*****3333|transunion',
      'MC1*****4444|experian',
    ]);
  });

  it('treats a "Collection" account type detail as a collection even when the type is Installment', () => {
    const html = identityIqReport([
      tradeline('PORTFOLIO RECOVERY', [
        ['Account #:', ['PR***9999', '-', '-']],
        ['Account Type:', ['Installment', '-', '-']],
        ['Account Type - Detail:', ['Collection', '-', '-']],
        ['Account Status:', ['Derogatory', '-', '-']],
        ['Payment Status:', ['Collection/Chargeoff', '-', '-']],
      ]),
    ]);
    const parsed = parseIdentityIQReport(html);
    expect(parsed.accounts[0].accountStatus).toBe('collection');
    expect(parsed.negativeItems.map(item => item.itemType)).toEqual(['collection']);
  });

  it('carries account number, amount, original creditor and clock dates on each item', () => {
    const item = report.negativeItems.find(n => n.accountNumber === 'MC1*****3333' && n.bureau === 'transunion');
    expect(item).toMatchObject({ itemType: 'collection', creditorName: 'MIDLAND CREDIT MANAGEMENT', originalCreditor: 'COMENITY BANK', amount: 81200 });
    expect(item?.dateOfFirstDelinquency?.toISOString()).toBe('2021-02-10T00:00:00.000Z');
    expect(item?.bureauStatedRemovalDate?.toISOString()).toBe('2028-02-01T00:00:00.000Z');
    const late = report.negativeItems.find(n => n.accountNumber === '517800******5555');
    expect(late?.itemType).toBe('late_payment');
  });

  it('sets presence from each bureau’s derogatory status, not from a date opened', () => {
    const capitalOne = report.derogatoryAccounts?.find(d => d.experian.accountNumber === '517800******5555');
    const item = report.negativeItems.find(n => n.accountNumber === '517800******5555')!;
    const presence = getNegativeItemPresence({ item, reportBureau: 'combined', derogatoryMatch: capitalOne });
    expect(presence).toMatchObject({ onTransunion: false, onExperian: true, onEquifax: false });
  });
});

describe('IdentityIQ parse feeding deletion matching', () => {
  const toRow = (account: ParsedAccount, id: string): MatchRow => ({
    id, bureau: account.bureau ?? null, creditorName: account.creditorName, originalCreditor: account.originalCreditor ?? null,
    accountNumber: account.accountNumber ?? null, accountType: account.accountType ?? null, accountStatus: account.accountStatus ?? null,
    dateOpened: account.dateOpened ?? null, balance: account.balance ?? null, isNegative: account.isNegative,
  });

  it('finds the charged-off Chase card still reported when the same creditor has a second card', () => {
    const baseline = toRow(accountOn('2222', 'transunion'), 'baseline');
    const proofRows = report.accounts.map((account, index) => toRow(account, `proof-${index}`));
    const result = classifyDeletion({ baseline, bureau: 'transunion', newRows: proofRows });
    expect(result.kind).toBe('present');
  });
});

describe('IdentityIQ clean bureaus and tradeline links', () => {
  it('never makes a negative item or derogatory account from raw "Unknown", "Paid" or "Closed" statuses on a clean bureau', () => {
    const html = identityIqReport([
      tradeline('SOME LENDER', [
        ['Account #:', ['9999****', '9999****', '-']],
        ['Account Status:', ['Closed', '-', 'Open']],
        ['Past Due:', ['$0.00', '-', '$0.00']],
        ['Payment Status:', ['Unknown', '-', 'Paid']],
      ], { newest: '2024-03', months: 3, transunion: { fill: true }, equifax: { fill: true } }),
    ]);
    const parsed = parseIdentityIQReport(html);
    expect(parsed.accounts.every(account => !account.isNegative)).toBe(true);
    expect(parsed.negativeItems).toEqual([]);
    expect(parsed.derogatoryAccounts).toEqual([]);
  });

  it('treats a past-due amount as derogatory on that bureau only', () => {
    const html = identityIqReport([
      tradeline('PAST DUE BANK', [
        ['Account #:', ['5555****', '5555****', '5555****']],
        ['Account Status:', ['Open', 'Open', 'Open']],
        ['Past Due:', ['$50.00', '$0.00', '$0.00']],
        ['Payment Status:', ['Current', 'Current', 'Current']],
      ]),
    ]);
    const parsed = parseIdentityIQReport(html);
    expect(parsed.negativeItems.map(item => item.bureau)).toEqual(['transunion']);
    expect(parsed.derogatoryAccounts?.[0]).toMatchObject({
      transunion: { isDerogatory: true }, experian: { isDerogatory: false }, equifax: { isDerogatory: false },
    });
  });

  it('types an item as late_payment from the late summary when the grid has no Year row', () => {
    const html = identityIqReport([
      tradeline('NO YEAR BANK', [
        ['Account #:', ['7777****', '-', '-']],
        ['Account Status:', ['Open', '-', '-']],
        ['Past Due:', ['$0.00', '-', '-']],
        ['Payment Status:', ['Current', '-', '-']],
      ], { newest: '2024-03', months: 6, omitYear: true, transunion: { fill: true, codes: { '2024-01': '30' } } }),
    ]);
    const parsed = parseIdentityIQReport(html);
    expect(parsed.negativeItems.map(item => item.itemType)).toEqual(['late_payment']);
  });

  it('does not borrow the next tradeline\'s payment grid', () => {
    const html = identityIqReport([
      tradeline('FIRST BANK', [['Account #:', ['1000****', '-', '-']], ['Account Status:', ['Open', '-', '-']]]),
      tradeline('SECOND BANK', [['Account #:', ['2000****', '-', '-']], ['Account Status:', ['Open', '-', '-']]], { newest: '2024-03', months: 3, transunion: { fill: true, codes: { '2024-02': '60' } } }),
    ]);
    const [first, second] = parseIdentityIQReport(html).accounts;
    expect(first.paymentHistoryGrid).toBeUndefined();
    expect(second.paymentHistoryGrid?.transunion?.['2024-02']).toBe('60');
  });

  it('sets tradelineGroup on every negative item and derogatory account, with the clean creditor name', () => {
    expect(report.negativeItems.every(item => !!item.tradelineGroup)).toBe(true);
    const groups = new Set(report.accounts.map(account => account.tradelineGroup));
    expect(report.derogatoryAccounts?.every(da => !!da.tradelineGroup && groups.has(da.tradelineGroup))).toBe(true);
    const midland = report.derogatoryAccounts?.filter(da => da.creditorName.startsWith('MIDLAND'));
    expect(midland?.map(da => da.creditorName)).toEqual(['MIDLAND CREDIT MANAGEMENT', 'MIDLAND CREDIT MANAGEMENT']);
    const item = report.negativeItems.find(n => n.accountNumber === '517800******5555')!;
    expect(report.derogatoryAccounts?.find(da => da.tradelineGroup === item.tradelineGroup)?.experian.accountNumber).toBe('517800******5555');
  });
});

describe('IdentityIQ recognised statuses, text fallback and dates', () => {
  it('treats a recognised late payment status as negative without a grid, typed late_payment', () => {
    const parsed = parseIdentityIQReport(identityIqReport([
      tradeline('LATE STATUS BANK', [
        ['Account #:', ['3000****', '-', '-']],
        ['Account Status:', ['Open', '-', '-']],
        ['Past Due:', ['$0.00', '-', '-']],
        ['Payment Status:', ['90 Days Late', '-', '-']],
      ]),
    ]));
    expect(parsed.negativeItems.map(item => item.itemType)).toEqual(['late_payment']);
    expect(parsed.negativeItems[0].riskSeverity).toBe('high');
    expect(parsed.derogatoryAccounts?.[0].transunion.isDerogatory).toBe(true);
  });

  it('treats an account type detail of Collection as a negative collection even when status and payment look clean', () => {
    const parsed = parseIdentityIQReport(identityIqReport([
      tradeline('DETAIL COLLECTOR', [
        ['Account #:', ['4000****', '-', '-']],
        ['Account Type - Detail:', ['Collection', '-', '-']],
        ['Account Status:', ['Open', '-', '-']],
        ['Past Due:', ['$0.00', '-', '-']],
        ['Payment Status:', ['Current', '-', '-']],
      ]),
    ]));
    expect(parsed.negativeItems.map(item => item.itemType)).toEqual(['collection']);
    expect(parsed.derogatoryAccounts).toHaveLength(1);
  });

  it('keeps an "Unknown" status clean', () => {
    const parsed = parseIdentityIQReport(identityIqReport([
      tradeline('UNKNOWN BANK', [
        ['Account #:', ['5000****', '-', '-']],
        ['Account Status:', ['Unknown', '-', '-']],
        ['Past Due:', ['$0.00', '-', '-']],
        ['Payment Status:', ['Unknown', '-', '-']],
      ]),
    ]));
    expect(parsed.negativeItems).toEqual([]);
    expect(parsed.derogatoryAccounts).toEqual([]);
  });

  it('never reads another bureau\'s free-text DOFD into a bureau that has none', () => {
    const html = `<html><body><div id="CreditScore"></div><address-history><div>
      <table class="crPrint"><tr><td>
        <div class="sub_header">TEXT ONLY BANK</div>
        <table class="rpt_content_table rpt_table4column">
          <tr><th></th><th>TransUnion</th><th>Experian</th><th>Equifax</th></tr>
          <tr><td>Account #:</td><td>8000****</td><td>8000****</td><td>-</td></tr>
          <tr><td>Account Status:</td><td>Derogatory</td><td>Derogatory</td><td>-</td></tr>
          <tr><td>Payment Status:</td><td>Collection/Chargeoff</td><td>Collection/Chargeoff</td><td>-</td></tr>
        </table>
        <div>TransUnion Date of First Delinquency: 01/15/2018</div>
      </td></tr></table></div></address-history></body></html>`;
    const parsed = parseIdentityIQReport(html);
    const on = (bureau: string) => parsed.accounts.find(a => a.bureau === bureau);
    expect(on('transunion')?.dateOfFirstDelinquency?.toISOString()).toBe('2018-01-15T00:00:00.000Z');
    expect(on('experian')?.dateOfFirstDelinquency).toBeUndefined();
  });

  it('rejects impossible calendar dates in a removal cell and keeps valid ones', () => {
    const removal = (cell: string) => parseIdentityIQReport(identityIqReport([
      tradeline('DATE BANK', [
        ['Account #:', ['6000****', '-', '-']],
        ['Account Status:', ['Closed - Charge Off', '-', '-']],
        ['Estimated Date of Removal:', [cell, '-', '-']],
      ]),
    ])).accounts[0].bureauStatedRemovalDate?.toISOString();
    expect(removal('02/30/2030')).toBeUndefined();
    expect(removal('02/28/2030')).toBe('2030-02-28T00:00:00.000Z');
    expect(removal('06/2030')).toBe('2030-06-01T00:00:00.000Z');
  });

  it('rates severity from the late summary when the grid has no Year row', () => {
    const severity = (code: '30' | '60' | '90') => parseIdentityIQReport(identityIqReport([
      tradeline('SEVERITY BANK', [
        ['Account #:', ['7000****', '-', '-']],
        ['Account Status:', ['Open', '-', '-']],
        ['Past Due:', ['$0.00', '-', '-']],
        ['Payment Status:', ['Current', '-', '-']],
      ], { newest: '2024-03', months: 6, omitYear: true, transunion: { fill: true, codes: { '2024-01': code } } }),
    ])).negativeItems[0].riskSeverity;
    expect(severity('30')).toBe('medium');
    expect(severity('60')).toBe('medium');
    expect(severity('90')).toBe('high');
  });
});
