import { describe, expect, it } from 'vitest';
import { parseSmartCreditReport } from '@/lib/parsers/smartcredit-parser';
import { parseHtmlCreditReport } from '@/lib/parsers/html-parser';
import { readStatus } from '@/lib/parsers/bureau-columns';

// Synthetic SmartCredit three-bureau report: no real SmartCredit file was available (see ticket 12).
type Rows = Array<[string, string, string, string]>;
const tradeline = (creditor: string, rows: Rows) => `
  <div class="account-item">
    <h3 class="creditor">${creditor}</h3>
    <table>
      <tr><th></th><th>TransUnion</th><th>Experian</th><th>Equifax</th></tr>
      ${rows.map(([label, tu, ex, eq]) => `<tr><td>${label}</td><td>${tu}</td><td>${ex}</td><td>${eq}</td></tr>`).join('')}
    </table>
  </div>`;

const report = (body: string) => `<html><head><meta name="generator" content="SmartCredit"></head><body>
  <div>SmartCredit Report</div>
  <div class="score-card" data-bureau="transunion">TransUnion 701</div>
  <div class="score-card" data-bureau="experian">Experian 688</div>
  <div class="score-card" data-bureau="equifax">Equifax 702</div>
  ${body}
</body></html>`;

const CLEAN_CARD = tradeline('AMEX', [
  ['Account #:', '3782****', '3782****', '3782****'],
  ['Account Type:', 'Charge Card', 'Charge Card', 'Charge Card'],
  ['Account Status:', 'Open', 'Open', 'Open'],
  ['Payment Status:', 'Current', 'Current', 'Current'],
  ['Balance:', '$300.00', '$300.00', '$300.00'],
  ['Credit Limit:', '$6,000.00', '$6,000.00', '$6,000.00'],
  ['Date Opened:', '03/30/2024', '03/30/2024', '03/30/2024'],
  ['Last Reported:', '11/30/2026', '11/30/2026', '11/30/2026'],
  ['Past Due:', '$0.00', '$0.00', '$0.00'],
]);

const CHARGED_OFF = tradeline('CAPITAL ONE', [
  ['Account #:', '5178****', '5178****', '-'],
  ['Account Type:', 'Revolving', 'Revolving', ''],
  ['Account Status:', 'Closed', 'Closed', ''],
  ['Payment Status:', 'Charged Off', 'Late 90 Days', ''],
  ['Balance:', '$1,250.00', '$1,250.00', ''],
  ['Original Creditor:', '', '', ''],
  ['Date of First Delinquency:', '04/01/2022', '05/01/2022', ''],
  ['Estimated Removal:', '04/2029', '05/2029', ''],
]);

describe('SmartCredit three-bureau HTML parser', () => {
  it('routes SmartCredit HTML to the dedicated parser with per-bureau scores', () => {
    const data = parseHtmlCreditReport(report(CLEAN_CARD));
    expect(data.detectedSource).toMatchObject({ source: 'smartcredit' });
    expect(data.detectedSource?.confidence).not.toBe('low');
    expect(data.scores).toEqual({ transunion: 701, experian: 688, equifax: 702 });
  });

  it('reads no delinquency from $300 balances, $6,000 limits, 03/30/2024 dates or "charge card"', () => {
    const data = parseSmartCreditReport(report(CLEAN_CARD));
    expect(data.accounts).toHaveLength(3);
    for (const account of data.accounts) {
      expect(account).toMatchObject({ accountStatus: 'open', paymentStatus: 'current', isNegative: false, balance: 30000, creditLimit: 600000 });
    }
    expect(data.negativeItems).toEqual([]);
  });

  it('emits one account per reporting bureau linked by tradelineGroup, skipping the empty bureau', () => {
    const data = parseSmartCreditReport(report(CLEAN_CARD + CHARGED_OFF));
    const capitalOne = data.accounts.filter((a) => a.creditorName === 'CAPITAL ONE');
    expect(capitalOne.map((a) => a.bureau)).toEqual(['transunion', 'experian']);
    expect(new Set(capitalOne.map((a) => a.tradelineGroup))).toEqual(new Set(['smartcredit-2']));
    expect(data.summary.totalAccounts).toBe(2);
  });

  it('checks charge-off before closed and keeps per-bureau dates on negative items', () => {
    const data = parseSmartCreditReport(report(CHARGED_OFF));
    const [tu, ex] = data.negativeItems;
    expect(tu).toMatchObject({ bureau: 'transunion', itemType: 'charge_off', accountNumber: '5178****', amount: 125000, tradelineGroup: 'smartcredit-1', riskSeverity: 'high' });
    expect(tu.dateOfFirstDelinquency?.toISOString()).toBe('2022-04-01T00:00:00.000Z');
    expect(tu.bureauStatedRemovalDate?.toISOString()).toBe('2029-04-01T00:00:00.000Z');
    expect(ex).toMatchObject({ bureau: 'experian', itemType: 'late_payment', riskSeverity: 'high' });
    expect(ex.dateOfFirstDelinquency?.toISOString()).toBe('2022-05-01T00:00:00.000Z');
    expect(data.negativeItems).toHaveLength(2);
  });

  it('rejects impossible dates instead of rolling them forward', () => {
    const data = parseSmartCreditReport(report(tradeline('BANK', [
      ['Account #:', '1111****', '', ''],
      ['Account Status:', 'Collection', '', ''],
      ['Date of First Delinquency:', '02/30/2022', '', ''],
    ])));
    expect(data.accounts[0].dateOfFirstDelinquency).toBeUndefined();
  });
});

describe('readStatus word boundaries', () => {
  it.each([
    [{ accountStatus: 'Open', accountType: 'Charge Card' }, 'open', false],
    [{ accountStatus: 'Closed', paymentStatus: 'Paid, Closed' }, 'closed', false],
    [{ accountStatus: 'Closed - Charged Off' }, 'charge_off', true],
    [{ accountStatus: 'Closed', paymentStatus: 'Collection Account' }, 'collection', true],
    [{ accountStatus: 'Open', paymentStatus: '30 Days Late' }, 'open', true],
    [{ accountStatus: 'Open', paymentStatus: 'Current; was 300 days ago' }, 'open', false],
    [{ accountStatus: 'Recollection pending' }, 'open', false],
  ])('%j reads as %s (derogatory %s)', (fields, accountStatus, derogatory) => {
    const reading = readStatus(fields);
    expect(reading.accountStatus).toBe(accountStatus);
    expect(reading.derogatory).toBe(derogatory);
  });
});

describe('SmartCredit label collisions', () => {
  it('keeps a charge-off when a "Status Date" row follows the status row', () => {
    const card = tradeline('CITI', [
      ['Account #:', '1111****', '1111****', '1111****'],
      ['Account Status:', 'Charged Off', 'Charged Off', 'Charged Off'],
      ['Status Date:', '03/2024', '03/2024', '03/2024'],
      ['Balance:', '$500.00', '$500.00', '$500.00'],
      ['Balance Updated:', '$0.00', '$0.00', '$0.00'],
    ]);
    const data = parseSmartCreditReport(report(card));
    expect(data.accounts).toHaveLength(3);
    for (const account of data.accounts) expect(account).toMatchObject({ accountStatus: 'charge_off', balance: 50000, isNegative: true });
  });

  it('keeps the first value written for a repeated label', () => {
    const card = tradeline('CITI', [
      ['Account #:', '1111****', '1111****', '1111****'],
      ['Account Status:', 'Charged Off', 'Charged Off', 'Charged Off'],
      ['Account Status:', 'Open', 'Open', 'Open'],
    ]);
    const data = parseSmartCreditReport(report(card));
    for (const account of data.accounts) expect(account.accountStatus).toBe('charge_off');
  });
});
