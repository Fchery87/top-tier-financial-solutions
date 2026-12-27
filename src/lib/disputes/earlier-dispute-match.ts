/**
 * Whether an earlier dispute was about the account a new letter covers. Each report import makes new item ids, so the
 * account is compared on its original parsed values, never staff corrections. Pure: the rows are passed in.
 */
import { accountNumberFields, decryptCreditAccountData, readableCreditorName } from '@/lib/db-encryption';
import { compareMaskedDigits, MATCH_THRESHOLDS, scoreCandidate, type MatchRow } from '@/lib/deletion-matching';
import { normalizeCreditor } from '@/lib/tradeline-matching';
import type { creditAccounts, negativeItems } from '@/db/schema';

type ItemRow = typeof negativeItems.$inferSelect;
type AccountRow = typeof creditAccounts.$inferSelect;

export interface ClientAccounts {
  items: ItemRow[];
  accounts: AccountRow[];
}

/** What a dispute recorded about one item it covered. */
export interface PriorItem {
  id?: string;
  kind: string;
  creditorName?: string;
  accountNumber?: string | null;
  accountNumberUnreadable?: true;
  itemType?: string;
}

export interface ItemMatch {
  level: 'certain' | 'uncertain' | null;
  /** The earlier ids of the same item. */
  priorIds: string[];
}

type Level = ItemMatch['level'];

/** The digits of an unreadable number could show a different account, so it can never make a match certain. */
type DisputedRow = MatchRow & { accountNumberUnreadable?: true };

const name = (value: string | null | undefined) => readableCreditorName(value) ?? '';

/** The item's account as the letter's bureau reported it on that report. */
function accountOf(item: ItemRow, bureau: string, accounts: AccountRow[]): AccountRow | undefined {
  const linked = accounts.find(account => account.id === item.creditAccountId);
  if (!linked) return undefined;
  return accounts.find(account => account.creditReportId === linked.creditReportId
    && account.bureau?.toLowerCase() === bureau
    && (account.id === linked.id || (linked.tradelineKey !== null && account.tradelineKey === linked.tradelineKey))) ?? linked;
}

function matchRow(item: ItemRow, bureau: string, accounts: AccountRow[]): DisputedRow {
  const found = accountOf(item, bureau, accounts);
  const account = found ? decryptCreditAccountData(found) as AccountRow : undefined;
  return {
    id: item.id,
    bureau,
    creditorName: name(account?.creditorName ?? item.creditorName),
    originalCreditor: name(item.originalCreditor ?? account?.originalCreditor) || null,
    ...accountNumberFields(account?.accountNumber),
    accountType: null,
    accountStatus: null,
    dateOpened: account?.dateOpened ?? null,
    balance: account?.balance ?? item.amount ?? null,
    isNegative: true,
  };
}

const CLEARLY_APART_MS = 62 * 24 * 60 * 60 * 1000;
const openedApart = (a: Date | null, b: Date | null) => a !== null && b !== null && Math.abs(a.getTime() - b.getTime()) > CLEARLY_APART_MS;

/** Certain needs the creditor and enough more to agree; anything merely plausible is uncertain. */
function compare(prior: DisputedRow, current: DisputedRow): Level {
  if (prior.accountNumberUnreadable || current.accountNumberUnreadable) {
    // Its digits might agree. If the accounts could then be one, that stays possible; it is never certain.
    const accountNumber = (prior.accountNumberUnreadable ? null : prior.accountNumber) ?? (current.accountNumberUnreadable ? (prior.accountNumberUnreadable ? '0000' : null) : current.accountNumber);
    return compare({ ...prior, accountNumber, accountNumberUnreadable: undefined }, { ...current, accountNumber, accountNumberUnreadable: undefined }) && 'uncertain';
  }
  const signals = scoreCandidate(prior, current);
  if (compareMaskedDigits(prior.accountNumber, current.accountNumber) === 'disagree') {
    // A single parsing slip leaves everything else agreeing.
    return signals.creditor === 'agree' && signals.dateOpened === 'agree' && signals.balanceWithin10Percent ? 'uncertain' : null;
  }
  if (signals.score >= MATCH_THRESHOLDS.present && signals.creditor === 'agree') return 'certain';
  // Two accounts of one company opened at clearly different times are different accounts, unless the numbers agree.
  if (signals.digits !== 'agree' && openedApart(prior.dateOpened, current.dateOpened)) return null;
  return signals.creditor === 'agree' || signals.score >= MATCH_THRESHOLDS.review ? 'uncertain' : null;
}

const sameAccount = (a: ItemRow, b: ItemRow, accounts: AccountRow[]) => {
  if (!a.creditAccountId || !b.creditAccountId) return false;
  if (a.creditAccountId === b.creditAccountId) return true;
  const key = (item: ItemRow) => accounts.find(account => account.id === item.creditAccountId)?.tradelineKey;
  return Boolean(key(a)) && key(a) === key(b);
};

function matchOne(prior: PriorItem, current: ItemRow, bureau: string, data: ClientAccounts): Level {
  const earlier = data.items.find(item => item.id === prior.id);
  // Two rows of one report: the parser already said whether they are one account.
  if (earlier && earlier.creditReportId && earlier.creditReportId === current.creditReportId) {
    if (sameAccount(earlier, current, data.accounts)) return 'certain';
    // Without a linked account the parser said nothing about whether they are one.
    if (earlier.creditAccountId && current.creditAccountId) return null;
    return scoreCandidate(matchRow(earlier, bureau, data.accounts), matchRow(current, bureau, data.accounts)).creditor === 'agree' ? 'uncertain' : null;
  }
  if (!earlier && !prior.creditorName && !prior.accountNumberUnreadable) return null;
  const before: DisputedRow = earlier ? matchRow(earlier, bureau, data.accounts) : {
    id: prior.id ?? '', bureau, creditorName: name(prior.creditorName), originalCreditor: null,
    ...accountNumberFields(prior.accountNumber), ...(prior.accountNumberUnreadable ? { accountNumberUnreadable: true as const } : {}), accountType: null, accountStatus: null, dateOpened: null, balance: null, isNegative: true,
  };
  const level = compare(before, matchRow(current, bureau, data.accounts));
  if (level !== 'certain') return level;
  // Another account on the current report that fits just as well makes the choice a guess. So does one that might, were
  // its number readable: losing a rival's number must never make this match more certain.
  const rival = data.items.some(item => {
    if (item.id === current.id || item.creditReportId !== current.creditReportId || item.creditAccountId === null || sameAccount(item, current, data.accounts)) return false;
    const row = matchRow(item, bureau, data.accounts);
    const fit = compare(before, row);
    return fit === 'certain' || (fit === 'uncertain' && row.accountNumberUnreadable === true);
  });
  return rival ? 'uncertain' : 'certain';
}

export function matchAccount(priors: PriorItem[], itemId: string, bureau: string, data: ClientAccounts): ItemMatch {
  const current = data.items.find(item => item.id === itemId);
  if (!current) return { level: null, priorIds: [] };
  const matches = priors.filter(prior => prior.kind === 'tradeline' && prior.id !== itemId)
    .map(prior => ({ prior, level: matchOne(prior, current, bureau, data) }));
  const certain = matches.filter(match => match.level === 'certain');
  return {
    level: certain.length > 0 ? 'certain' : matches.some(match => match.level === 'uncertain') ? 'uncertain' : null,
    priorIds: certain.flatMap(match => match.prior.id ? [match.prior.id] : []),
  };
}

/** An inquiry or personal-information entry as one report listed it. */
export interface NamedRow {
  id: string;
  kind: 'inquiry' | 'personal_info';
  creditReportId: string | null;
  bureau?: string | null;
  /** The disputed personal value, or the company that inquired. Null when it cannot be read. */
  value: string | null;
  /** The kind of personal information. */
  type?: string | null;
  /** When the inquiry was made. */
  date?: Date | null;
}

const infoType = (value: string | null | undefined) => (value ?? '').replace(/^personal_info_/, '').toLowerCase();
const plainValue = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const houseNumber = (value: string) => /^\s*(\d+)/.exec(value)?.[1] ?? null;
const zip = (value: string) => /\b(\d{5})(?:-\d{4})?\s*$/.exec(value)?.[1] ?? null;

/** Two ways of writing one address: the same house number, and no ZIP code that says otherwise. */
function likeAddress(a: string, b: string): boolean {
  if (!houseNumber(a) || houseNumber(a) !== houseNumber(b)) return false;
  return !zip(a) || !zip(b) || zip(a) === zip(b);
}

/** One bureau's own copy of an entry is not a second entry. */
const sameBureau = (a: NamedRow, b: NamedRow) => !a.bureau || !b.bureau || a.bureau.toLowerCase() === b.bureau.toLowerCase();

const day = (date: Date | null | undefined) => date ? date.toISOString().slice(0, 10) : null;

/** Whether two entries are the same one: certain needs the same value, and for an inquiry the same date. */
function compareNamed(earlier: NamedRow, current: NamedRow): Level {
  if (earlier.creditReportId && earlier.creditReportId === current.creditReportId) return null;
  if (current.kind === 'personal_info') {
    const sameType = infoType(earlier.type) === infoType(current.type);
    if (!earlier.value || !current.value) return sameType ? 'uncertain' : null;
    const address = /address/.test(infoType(earlier.type)) && /address/.test(infoType(current.type));
    const same = plainValue(earlier.value) === plainValue(current.value);
    // A current address becomes a previous one, and a name an alias, between reports.
    if (same) return sameType ? 'certain' : 'uncertain';
    return address && likeAddress(earlier.value, current.value) ? 'uncertain' : null;
  }
  if (!earlier.value || !current.value) return 'uncertain';
  if (normalizeCreditor(earlier.value) !== normalizeCreditor(current.value)) return null;
  if (!day(earlier.date) || !day(current.date)) return 'uncertain';
  return day(earlier.date) === day(current.date) ? 'certain' : null;
}

/** Matches an inquiry or personal-information item. Without the stored entries, the same name or type only warns. */
export function matchNamedItem(
  priors: PriorItem[],
  item: { id: string; kind: string; name?: string; itemType?: string },
  rows: NamedRow[],
): ItemMatch {
  const current = rows.find(row => row.id === item.id);
  // A second entry like it on the same report makes the choice a guess.
  const twin = current && rows.some(row => row.id !== current.id && row.kind === current.kind && sameBureau(row, current)
    && row.creditReportId === current.creditReportId && compareNamed({ ...row, creditReportId: null }, current) === 'certain');
  const matches = priors.filter(prior => prior.kind === item.kind && prior.id !== item.id).map((prior): { id?: string; level: Level } => {
    const earlier = rows.find(row => row.id === prior.id);
    if (earlier && current) {
      const level = compareNamed(earlier, current);
      return { id: prior.id, level: level === 'certain' && twin ? 'uncertain' : level };
    }
    if (item.kind === 'personal_info') {
      const type = infoType(prior.itemType);
      return { level: !type || type === infoType(item.itemType) ? 'uncertain' : null };
    }
    const wanted = normalizeCreditor(item.name ?? '');
    return { level: wanted !== '' && normalizeCreditor(prior.creditorName ?? '') === wanted ? 'uncertain' : null };
  });
  const certain = matches.filter(match => match.level === 'certain');
  return {
    level: certain.length > 0 ? 'certain' : matches.some(match => match.level === 'uncertain') ? 'uncertain' : null,
    priorIds: certain.flatMap(match => match.id ? [match.id] : []),
  };
}
