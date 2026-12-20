// Shared reading of three-bureau report rows (label, then one value per bureau) for the
// SmartCredit HTML parser and the IdentityIQ / SmartCredit PDF extractors.
// Statuses are read only from dedicated status fields, with whole-word patterns, so a
// balance ($300), a limit ($6,000), a date (03/30/2024) or "charge card" is never a delinquency.

import type { ParsedAccount, ParsedAccountBureau, ParsedCreditData, ParsedNegativeItem } from './pdf-parser';
import { parseMonthDayYearDate, parseMonthYearDate } from './report-date';

export const BUREAUS: readonly ParsedAccountBureau[] = ['transunion', 'experian', 'equifax'];

export type BureauField =
  | 'accountNumber' | 'accountType' | 'accountTypeDetail' | 'accountStatus' | 'paymentStatus'
  | 'balance' | 'creditLimit' | 'highCredit' | 'monthlyPayment' | 'pastDue'
  | 'dateOpened' | 'dateReported' | 'dateOfLastPayment' | 'dateOfLastActivity'
  | 'dateOfFirstDelinquency' | 'removalDate' | 'originalCreditor' | 'comments';

// Order matters: more specific labels first. Status, type and balance labels must be exactly that
// phrase (fieldForLabel strips a trailing colon), so "Status Date" or "Balance Updated" is not a status or balance.
const FIELD_LABELS: Array<[RegExp, BureauField]> = [
  [/^date\s*of\s*first\s*delinquency|^dofd\b/i, 'dateOfFirstDelinquency'],
  [/removed\s*by|removal\s*date|on\s*record\s*until|estimated\s{0,5}(?:date\s{0,5}of\s{0,5})?removal/i, 'removalDate'],
  [/^original\s*creditor/i, 'originalCreditor'],
  [/^(?:account|acct)\s*(?:#|no\.?|number)/i, 'accountNumber'],
  [/^account\s*type\s*-\s*detail/i, 'accountTypeDetail'],
  [/^(?:account\s*)?type$/i, 'accountType'],
  [/^payment\s*status$|^pay\s*status$/i, 'paymentStatus'],
  [/^(?:account\s*)?status$|^condition$/i, 'accountStatus'],
  [/^(?:current\s*|account\s*)?balance(?:\s*owed)?$|^amount\s*owed$/i, 'balance'],
  [/^credit\s*limit|^limit\b/i, 'creditLimit'],
  [/^high\s*(?:credit|balance)/i, 'highCredit'],
  [/^monthly\s*payment|^payment\s*amount/i, 'monthlyPayment'],
  [/^past\s*due/i, 'pastDue'],
  [/^date\s*opened|^opened\b/i, 'dateOpened'],
  [/^last\s*reported|^date\s*reported|^reported\b/i, 'dateReported'],
  [/^date\s*of\s*last\s*payment|^last\s*payment/i, 'dateOfLastPayment'],
  [/^date\s*(?:of\s*)?last\s*activ|^last\s*activ/i, 'dateOfLastActivity'],
  [/^comments?|^remarks?/i, 'comments'],
];

export function fieldForLabel(label: string): BureauField | undefined {
  const clean = label.replace(/:\s*$/, '').trim();
  return FIELD_LABELS.find(([pattern]) => pattern.test(clean))?.[1];
}

export function bureauForLabel(label: string): ParsedAccountBureau | undefined {
  const t = label.toLowerCase().replace(/\s+/g, '');
  if (t === 'transunion' || t === 'tu') return 'transunion';
  if (t === 'experian' || t === 'exp' || t === 'ex') return 'experian';
  if (t === 'equifax' || t === 'eqf' || t === 'eq') return 'equifax';
  return undefined;
}

const EMPTY = /^(?:-+|—|n\/?a|none)?$/i;

export function cleanValue(raw: string | undefined | null): string | undefined {
  const value = (raw ?? '').replace(/\s+/g, ' ').trim();
  return EMPTY.test(value) ? undefined : value;
}

/** Money in integer cents. */
export function parseMoney(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const clean = raw.replace(/,/g, '');
  const match = clean.match(/(-)?\$?\s*(-)?(\d+(?:\.\d{1,2})?)/);
  if (!match) return undefined;
  // A minus sign or accounting parentheses make the amount a credit, e.g. "-$50.00" or "($50.00)".
  const negative = !!(match[1] || match[2]) || /^\s*\(.*\)\s*$/.test(clean);
  const cents = Math.round(parseFloat(match[3]) * 100);
  return negative && cents !== 0 ? -cents : cents;
}

/** MM/DD/YYYY or MM/YYYY; impossible calendar dates are rejected, not rolled forward. */
export function parseDateCell(raw: string | undefined): Date | undefined {
  if (!raw) return undefined;
  const full = raw.match(/\b(\d{1,2}[/-]\d{1,2}[/-]\d{2,4})\b/);
  if (full) return parseMonthDayYearDate(full[1]);
  const monthYear = raw.match(/\b(\d{1,2}[/-]\d{4})\b/);
  return monthYear ? parseMonthYearDate(monthYear[1]) : undefined;
}

// A range such as "30-59 Days Late" reads by its lower bound.
// "Never 30 days late" is not a late payment: the whole phrase is negated, not just its last word.
const LATE = /(?<!\b(?:never|no|not|non)[\s-]+)\b(?:late\s*(30|60|90|120|150|180)|(30|60|90|120|150|180)(?:\s*-\s*\d{2,3})?\s*days?\s*(?:late|past\s*due|delinquent))\b/i;
// Negation may sit before "in" or "placed for" ("Not in collection"), so the lookbehind skips those words.
const COLLECTION = /(?<!\b(?:never|no|not|non)[\s-]+(?:(?:in|placed\s+for)\s+)?)\bcollections?\b/i;
const CHARGE_OFF = /(?<!\b(?:never|no|not|non)[\s-]+)\b(?:charg(?:e|ed)[\s-]*off|chargeoff|written\s+off|profit\s+and\s+loss)\b/i;
const CLOSED = /\bclosed\b/i;
const PAID = /\bpaid\b/i;
// "Never delinquent", "no derogatory" and "not delinquent" are clean statuses, not derogatory ones.
const DEROGATORY = /(?<!\b(?:never|no|not|non)[\s-]+)\b(?:derog(?:atory)?|delinquent|repossess(?:ion|ed)|foreclos(?:ure|ed)|bankruptcy|settled\s+for\s+less)\b/i;

// A negated late or delinquent phrase as a whole: "never 30 days delinquent", "no delinquency", "not late 90".
// Only day counts and a few filler words may sit between the negation and the term, and a "|" field break
// ends the phrase, so a positive value in another status field is never removed.
const NEGATED_LATE_PHRASE = /\b(?:never|no|not|non)[\s-]+(?:(?:\d{2,3}(?:\s*-\s*\d{2,3})?\s*days?|been|currently|in)\s+){0,3}(?:late|delinquen(?:t|cy)|derog(?:atory)?|past\s+due)\b(?:\s+\d{2,3}\b)?/gi;
const withoutNegatedLate = (status: string) => status.replace(NEGATED_LATE_PHRASE, ' ');

export interface StatusReading {
  accountStatus: 'open' | 'closed' | 'collection' | 'charge_off' | 'paid';
  /** current, collection, charge_off or N_days_late. */
  paymentStatus: string;
  lateDays: number;
  derogatory: boolean;
}

/**
 * Reads the account and payment status from the dedicated status fields only.
 * Charge-off, then collection, are checked before closed, so "Closed - charged off" is a charge-off.
 */
export function readStatus(fields: { accountStatus?: string; paymentStatus?: string; accountType?: string; accountTypeDetail?: string }): StatusReading {
  const status = [fields.accountStatus, fields.paymentStatus].filter(Boolean).join(' | ');
  const type = [fields.accountType, fields.accountTypeDetail].filter(Boolean).join(' ');
  const positive = withoutNegatedLate(status);
  const lateMatch = positive.match(LATE);
  const lateDays = lateMatch ? parseInt(lateMatch[1] ?? lateMatch[2], 10) : 0;

  let accountStatus: StatusReading['accountStatus'] = 'open';
  // Charge-off wording wins over collection ("Collection/Chargeoff"), as in the IdentityIQ HTML parser;
  // a collection account type counts only when the status has no charge-off.
  if (CHARGE_OFF.test(status)) accountStatus = 'charge_off';
  else if (COLLECTION.test(status) || COLLECTION.test(type)) accountStatus = 'collection';
  else if (CLOSED.test(status)) accountStatus = 'closed';
  else if (PAID.test(status)) accountStatus = 'paid';

  let paymentStatus = 'current';
  if (accountStatus === 'collection') paymentStatus = 'collection';
  else if (accountStatus === 'charge_off') paymentStatus = 'charge_off';
  else if (lateDays) paymentStatus = `${lateDays}_days_late`;

  const derogatory = accountStatus === 'collection' || accountStatus === 'charge_off' || lateDays >= 30 || DEROGATORY.test(positive);
  return { accountStatus, paymentStatus, lateDays, derogatory };
}

export function accountTypeFor(type: string | undefined, detail: string | undefined, status: StatusReading): string {
  const t = `${type ?? ''} ${detail ?? ''}`.toLowerCase();
  // A debt buyer's account stays a collection even when its status says charged off.
  if (status.accountStatus === 'collection' || COLLECTION.test(t)) return 'collection';
  if (/\bcredit\s*card\b|\brevolving\b|\bcharge\s*card\b/.test(t)) return 'credit_card';
  if (/\bauto\b|\bvehicle\b/.test(t)) return 'auto_loan';
  if (/\bmortgage\b|\breal\s*estate\b/.test(t)) return 'mortgage';
  if (/\bstudent\b|\beducation/.test(t)) return 'student_loan';
  if (/\binstallment\b|\bpersonal\s*loan\b/.test(t)) return 'personal_loan';
  return 'other';
}

export type BureauValues = Partial<Record<BureauField, string>>;

/** Builds one bureau's account from its column of values. */
export function buildBureauAccount(input: {
  creditorName: string;
  bureau: ParsedAccountBureau;
  values: BureauValues;
  tradelineGroup: string;
  sourceText?: string;
}): ParsedAccount | undefined {
  const v = input.values;
  // A bureau column with no account number, status or balance does not report this tradeline.
  if (!v.accountNumber && !v.accountStatus && !v.paymentStatus && !v.balance) return undefined;
  const status = readStatus(v);
  const account: ParsedAccount = {
    creditorName: input.creditorName,
    accountNumber: v.accountNumber,
    accountType: accountTypeFor(v.accountType, v.accountTypeDetail, status),
    accountStatus: status.accountStatus,
    paymentStatus: status.paymentStatus,
    balance: parseMoney(v.balance),
    creditLimit: parseMoney(v.creditLimit),
    highCredit: parseMoney(v.highCredit),
    monthlyPayment: parseMoney(v.monthlyPayment),
    pastDueAmount: parseMoney(v.pastDue),
    dateOpened: parseDateCell(v.dateOpened),
    dateReported: parseDateCell(v.dateReported),
    dateOfLastPayment: parseDateCell(v.dateOfLastPayment),
    dateOfLastActivity: parseDateCell(v.dateOfLastActivity),
    dateOfFirstDelinquency: parseDateCell(v.dateOfFirstDelinquency),
    bureauStatedRemovalDate: parseDateCell(v.removalDate),
    originalCreditor: v.originalCreditor,
    bureau: input.bureau,
    tradelineGroup: input.tradelineGroup,
    remarks: v.comments,
    isNegative: status.derogatory || (parseMoney(v.pastDue) ?? 0) > 0,
    riskLevel: riskFor(status),
    sourceText: input.sourceText,
  };
  account.bureauEvidence = {
    [input.bureau]: Object.fromEntries(Object.entries({
      // The evidence keeps the bureau's own type wording; the account carries the normalized type.
      accountNumber: account.accountNumber, accountType: v.accountType ?? account.accountType, accountStatus: account.accountStatus,
      balance: account.balance, creditLimit: account.creditLimit, highCredit: account.highCredit,
      monthlyPayment: account.monthlyPayment, pastDueAmount: account.pastDueAmount, paymentStatus: account.paymentStatus,
      dateOpened: account.dateOpened, dateReported: account.dateReported, sourceText: input.sourceText,
    }).filter(([, value]) => value !== undefined)),
  };
  return account;
}

function riskFor(status: StatusReading): string {
  if (status.accountStatus === 'collection' || status.accountStatus === 'charge_off' || status.lateDays >= 120) return 'severe';
  if (status.lateDays >= 90) return 'high';
  if (status.lateDays >= 60) return 'medium';
  return 'low';
}

/** One negative item per negative bureau account. */
export function negativeItemsFor(accounts: ParsedAccount[]): ParsedNegativeItem[] {
  return accounts.filter((account) => account.isNegative).map((account) => {
    const late = account.paymentStatus?.match(/^(\d+)_days_late$/);
    const lateDays = late ? parseInt(late[1], 10) : 0;
    const itemType = account.accountStatus === 'collection' ? 'collection'
      : account.accountStatus === 'charge_off' ? 'charge_off'
        : lateDays ? 'late_payment' : 'derogatory';
    return {
      itemType,
      creditorName: account.creditorName,
      originalCreditor: account.originalCreditor,
      accountNumber: account.accountNumber,
      amount: account.balance,
      dateReported: account.dateReported,
      dateOfLastActivity: account.dateOfLastActivity,
      dateOfFirstDelinquency: account.dateOfFirstDelinquency,
      bureauStatedRemovalDate: account.bureauStatedRemovalDate,
      bureau: account.bureau,
      tradelineGroup: account.tradelineGroup,
      riskSeverity: itemType === 'collection' || itemType === 'charge_off' || lateDays >= 90 ? 'high' : 'medium',
    };
  });
}

export function summarize(accounts: ParsedAccount[]): ParsedCreditData['summary'] {
  // One tradeline reported by three bureaus counts once.
  const groups = new Map<string, ParsedAccount[]>();
  accounts.forEach((account, index) => {
    const key = account.tradelineGroup ?? `single-${index}`;
    groups.set(key, [...(groups.get(key) ?? []), account]);
  });
  const tradelines = [...groups.values()];
  const isOpen = (group: ParsedAccount[]) => group.some((a) => a.accountStatus === 'open');
  let totalDebt = 0;
  let totalCreditLimit = 0;
  for (const group of tradelines) {
    totalDebt += Math.max(0, ...group.map((a) => a.balance ?? 0));
    totalCreditLimit += Math.max(0, ...group.map((a) => a.creditLimit ?? 0));
  }
  return {
    totalAccounts: tradelines.length,
    openAccounts: tradelines.filter(isOpen).length,
    closedAccounts: tradelines.filter((group) => !isOpen(group)).length,
    totalDebt,
    totalCreditLimit,
    utilizationPercent: totalCreditLimit > 0 ? Math.round((totalDebt / totalCreditLimit) * 100) : 0,
  };
}

// Bureau name, then a score keyword within a short window, then the number. A number followed by
// "-digit" (a phone number) or a street word (an address) is not a score. Every gap is bounded.
const SCORE_PATTERN = new RegExp(
  '\\b(TransUnion|Experian|Equifax)\\b[^\\d\\n]{0,30}?(?:score|fico)[^\\d\\n]{0,10}(?:\\d(?:\\.\\d)?[^\\d\\n]{0,5})?\\b(\\d{3})\\b'
  + '(?!\\s{0,3}-\\s{0,3}\\d)'
  + '(?!\\s{1,3}(?:[A-Za-z]{1,12}\\s{1,3})?(?:street|st|avenue|ave|boulevard|blvd|road|rd|drive|dr|lane|ln|way|suite|ste|court|ct|highway|hwy|parkway|pkwy)\\b)',
  'gi',
);

/** Scores only when a bureau name sits next to a plausible score; never one score copied to every bureau. */
export function scoresFromText(text: string): ParsedCreditData['scores'] {
  const scores: ParsedCreditData['scores'] = {};
  for (const match of text.matchAll(SCORE_PATTERN)) {
    const bureau = bureauForLabel(match[1]);
    const score = parseInt(match[2], 10);
    if (bureau && score >= 300 && score <= 850 && scores[bureau] === undefined) scores[bureau] = score;
  }
  return scores;
}
