/**
 * Synthetic IdentityIQ 3-bureau HTML, built to the same markup as real IdentityIQ exports:
 * one `table.crPrint` per tradeline with a `div.sub_header` creditor line, a 4-column
 * `Label | TransUnion | Experian | Equifax` table, and a two-year `table.addr_hsrty` grid with
 * Month, Year and one row per bureau. Every name and number here is invented.
 */

type Cells = [transunion: string, experian: string, equifax: string];
type Code = 'OK' | '30' | '60' | '90' | '120' | '150' | '180' | 'CO' | 'COL';

interface FixtureHistory {
  /** Newest month shown, as YYYY-MM. The grid runs backwards from here, as IdentityIQ prints it. */
  newest: string;
  months: number;
  /** Leave out the Year row, as some exports do. */
  omitYear?: boolean;
  /** Per bureau: month (YYYY-MM) -> code. Months not listed print as OK when `fill` is true, else blank. */
  transunion?: { fill: boolean; codes?: Record<string, Code> };
  experian?: { fill: boolean; codes?: Record<string, Code> };
  equifax?: { fill: boolean; codes?: Record<string, Code> };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const CODE_CELL: Record<Code, { cls: string; text: string }> = {
  OK: { cls: 'hstry-ok', text: 'OK' },
  '30': { cls: 'hstry-30', text: '30' },
  '60': { cls: 'hstry-60', text: '60' },
  '90': { cls: 'hstry-90', text: '90' },
  '120': { cls: 'hstry-120', text: '120' },
  '150': { cls: 'hstry-150', text: '150' },
  '180': { cls: 'hstry-180', text: '180' },
  CO: { cls: 'hstry-other', text: 'CO' },
  COL: { cls: 'hstry-co', text: 'C' },
};

function infoCell(value: string): string {
  return `<td class="info"><ng-repeat class="ng-binding ng-scope">${value}</ng-repeat></td>`;
}

function historyTable(history: FixtureHistory): string {
  const [year, month] = history.newest.split('-').map(Number);
  const keys: string[] = [];
  for (let i = 0; i < history.months; i++) {
    const index = year * 12 + (month - 1) - i;
    keys.push(`${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`);
  }
  const cell = (cls: string, text: string) => `<td class="info ng-binding ng-scope${cls ? ` ${cls}` : ''}">${text}</td>`;
  const bureauRow = (label: string, spec: FixtureHistory['transunion'], alt: boolean) => `
          <tr><td class="label leftHeader${alt ? ' rowAlt' : ''}">${label}</td>${keys.map(key => {
    const code = spec?.codes?.[key] ?? (spec?.fill ? 'OK' : undefined);
    return code ? cell(CODE_CELL[code].cls, CODE_CELL[code].text) : cell('', '');
  }).join('')}</tr>`;
  return `
      <div class="hstry-header hstry-header-2yr">Two-Year payment history<img></div>
      <table class="rpt_content_table addr_hsrty"><tbody>
          <tr><td class="label leftHeader rowAlt">Month</td>${keys.map(key => cell('', MONTHS[Number(key.slice(5)) - 1])).join('')}</tr>
${history.omitYear ? '' : `
          <tr><td class="label leftHeader">Year</td>${keys.map(key => cell('', key.slice(2, 4))).join('')}</tr>`}${bureauRow('TransUnion', history.transunion, true)}${bureauRow('Experian', history.experian, false)}${bureauRow('Equifax', history.equifax, true)}
      </tbody></table>`;
}

export function tradeline(header: string, rows: Array<[label: string, cells: Cells]>, history?: FixtureHistory): string {
  return `
  <table class="crPrint ng-scope"><tbody><tr><td class="ng-binding"><ng-include class="ng-scope">
    <span class="ng-binding ng-scope"></span>
    <div class="sub_header ng-binding ng-scope">${header}</div>
    <table class="rpt_content_table rpt_content_header rpt_table4column ng-scope"><tbody>
      <tr><th></th><th class="headerTUC">TransUnion</th><th class="headerEXP">Experian</th><th class="headerEQF">Equifax</th></tr>
      ${rows.map(([label, cells], i) => `<tr${i % 2 === 0 ? ' class="rowAlt"' : ''}><td class="label">${label}</td>${cells.map(infoCell).join('')}</tr>`).join('\n      ')}
    </tbody></table>
  </ng-include>${history ? historyTable(history) : ''}</td></tr></tbody></table>`;
}

export function identityIqReport(tradelines: string[]): string {
  return `<html><body>
  <div id="CreditScore"></div>
  <div><address-history><div>${tradelines.map(t => `<ng-repeat class="ng-scope"><ng-include class="ng-scope">${t}</ng-include></ng-repeat>`).join('')}</div></address-history></div>
</body></html>`;
}

/**
 * Two Chase cards and two Midland collections under the same creditor names, a charged-off card with
 * per-bureau DOFD and removal rows and a month grid that shows re-aging, lates after the charge-off and
 * a month the bureaus disagree on, plus a Capital One card that is clean on Equifax but late on Experian.
 */
export const MULTI_ACCOUNT_REPORT = identityIqReport([
  tradeline('CHASE CARD', [
    ['Account #:', ['426600******1111', '426600******1111', '426600******1111']],
    ['Account Type:', ['Revolving', 'Revolving', 'Revolving']],
    ['Account Status:', ['Open', 'Open', 'Open']],
    ['Monthly Payment:', ['$35.00', '$35.00', '$35.00']],
    ['Date Opened:', ['03/15/2019', '03/15/2019', '03/15/2019']],
    ['Balance:', ['$1,234.56', '$1,234.56', '$1,234.56']],
    ['High Credit:', ['$2,000.00', '$2,000.00', '$2,000.00']],
    ['Credit Limit:', ['$5,000.00', '$5,000.00', '$5,000.00']],
    ['Past Due:', ['$0.00', '$0.00', '$0.00']],
    ['Payment Status:', ['Current', 'Current', 'Current']],
    ['Last Reported:', ['03/31/2024', '03/30/2024', '03/28/2024']],
    ['Comments:', ['-', '-', '-']],
  ], { newest: '2024-03', months: 12, transunion: { fill: true }, experian: { fill: true }, equifax: { fill: true } }),
  tradeline('CHASE CARD', [
    ['Account #:', ['426600******2222', '426600******2222', '426600******2222']],
    ['Account Type:', ['Revolving', 'Revolving', 'Revolving']],
    ['Account Status:', ['Closed - Charge Off', 'Closed - Charge Off', 'Derogatory']],
    ['Monthly Payment:', ['$0.00', '$0.00', '$0.00']],
    ['Date Opened:', ['07/01/2018', '07/01/2018', '07/01/2018']],
    ['Balance:', ['$2,500.00', '$2,500.00', '$2,500.00']],
    ['Credit Limit:', ['$3,000.00', '$3,000.00', '$3,000.00']],
    ['Past Due:', ['$2,500.00', '$2,500.00', '$2,500.00']],
    ['Payment Status:', ['Collection/Chargeoff', 'Collection/Chargeoff', 'Collection/Chargeoff']],
    ['Last Reported:', ['03/31/2024', '03/30/2024', '03/28/2024']],
    ['Date of First Delinquency:', ['06/01/2023', '01/01/2023', '--']],
    ['Estimated Date of Removal:', ['06/2030', '01/2030', 'N/A']],
  ], {
    newest: '2024-03', months: 18,
    transunion: { fill: true, codes: { '2023-01': '60', '2023-03': 'CO', '2023-05': '30' } },
    experian: { fill: true, codes: { '2023-03': 'CO' } },
    equifax: { fill: true, codes: { '2023-03': 'CO' } },
  }),
  tradeline('MIDLAND CREDIT MANAGEMENT (Original Creditor: 12 COMENITY BANK)', [
    ['Account #:', ['MC1*****3333', 'MC1*****3333', '-']],
    ['Account Type:', ['Collection', 'Collection', '']],
    ['Account Status:', ['Derogatory', 'Closed - Collection', '']],
    ['Date Opened:', ['04/01/2022', '04/01/2022', '-']],
    ['Balance:', ['$812.00', '$812.00', '-']],
    ['Past Due:', ['$812.00', '$812.00', '-']],
    ['Payment Status:', ['Collection/Chargeoff', 'Collection/Chargeoff', '']],
    ['Last Reported:', ['02/29/2024', '02/27/2024', '-']],
    ['Original Creditor:', ['COMENITY BANK', 'COMENITY BANK', '-']],
    ['Date of First Delinquency:', ['02/10/2021', '03/12/2021', '-']],
    ['Estimated Date of Removal:', ['02/2028', '03/2028', '-']],
  ], {
    newest: '2024-02', months: 6,
    transunion: { fill: false, codes: { '2023-12': 'COL', '2024-01': 'COL', '2024-02': 'COL' } },
    experian: { fill: false, codes: { '2024-02': 'COL' } },
  }),
  tradeline('MIDLAND CREDIT MANAGEMENT (Original Creditor: 09 SYNCHRONY BANK)', [
    ['Account #:', ['', 'MC1*****4444', '']],
    ['Account Type:', ['', 'Collection', '']],
    ['Account Status:', ['', 'Derogatory', '']],
    ['Balance:', ['', '$455.00', '']],
    ['Payment Status:', ['', 'Collection/Chargeoff', '']],
    ['Last Reported:', ['', '01/31/2024', '']],
  ]),
  tradeline('CAPITAL ONE', [
    ['Account #:', ['-', '517800******5555', '517800******5555']],
    ['Account Type:', ['-', 'Revolving', 'Revolving']],
    ['Account Status:', ['-', 'Derogatory', 'Open']],
    ['Date Opened:', ['-', '05/20/2020', '05/20/2020']],
    ['Balance:', ['-', '$640.10', '$640.10']],
    ['Credit Limit:', ['-', '$1,000.00', '$1,000.00']],
    ['Payment Status:', ['-', 'Late 90 Days', 'Current']],
    ['Last Reported:', ['-', '03/15/2024', '03/12/2024']],
  ], { newest: '2024-03', months: 6, experian: { fill: true, codes: { '2024-01': '90' } }, equifax: { fill: true } }),
]);
