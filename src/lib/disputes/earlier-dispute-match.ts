/**
 * Whether an earlier dispute was about the account a new letter covers. Each report import makes new item ids, so the
 * account is compared on its original parsed values, never staff corrections. Pure: the rows are passed in.
 */
import { decryptCreditAccountData, readableCreditorName } from '@/lib/db-encryption';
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
  accountNumber?: string;
  itemType?: string;
}

export interface ItemMatch {
  level: 'certain' | 'uncertain' | null;
  /** The earlier ids of the same item. */
  priorIds: string[];
}

type Level = ItemMatch['level'];

const name = (value: string | null | undefined) => readableCreditorName(value) ?? '';

/** The item's account as the letter's bureau reported it on that report. */
function accountOf(item: ItemRow, bureau: string, accounts: AccountRow[]): AccountRow | undefined {
  const linked = accounts.find(account => account.id === item.creditAccountId);
  if (!linked) return undefined;
  return accounts.find(account => account.creditReportId === linked.creditReportId
    && account.bureau?.toLowerCase() === bureau
    && (account.id === linked.id || (linked.tradelineKey !== null && account.tradelineKey === linked.tradelineKey))) ?? linked;
}

function matchRow(item: ItemRow, bureau: string, accounts: AccountRow[]): MatchRow {
  const found = accountOf(item, bureau, accounts);
  const account = found ? decryptCreditAccountData(found) as AccountRow : undefined;
  return {
    id: item.id,
    bureau,
    creditorName: name(account?.creditorName ?? item.creditorName),
    originalCreditor: name(item.originalCreditor ?? account?.originalCreditor) || null,
    accountNumber: account?.accountNumber ?? null,
    accountType: null,
    accountStatus: null,
    dateOpened: account?.dateOpened ?? null,
    balance: account?.balance ?? item.amount ?? null,
    isNegative: true,
  };
}

/** Certain needs the creditor and enough more to agree; anything merely plausible is uncertain. */
function compare(prior: MatchRow, current: MatchRow): Level {
  const signals = scoreCandidate(prior, current);
  if (compareMaskedDigits(prior.accountNumber, current.accountNumber) === 'disagree') {
    // A single parsing slip leaves everything else agreeing.
    return signals.creditor === 'agree' && signals.dateOpened === 'agree' && signals.balanceWithin10Percent ? 'uncertain' : null;
  }
  if (signals.score >= MATCH_THRESHOLDS.present && signals.creditor === 'agree') return 'certain';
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
  if (earlier && earlier.creditReportId === current.creditReportId && earlier.creditAccountId && current.creditAccountId) {
    return sameAccount(earlier, current, data.accounts) ? 'certain' : null;
  }
  if (!earlier && !prior.creditorName) return null;
  const before: MatchRow = earlier ? matchRow(earlier, bureau, data.accounts) : {
    id: prior.id ?? '', bureau, creditorName: name(prior.creditorName), originalCreditor: null,
    accountNumber: prior.accountNumber ?? null, accountType: null, accountStatus: null, dateOpened: null, balance: null, isNegative: true,
  };
  const level = compare(before, matchRow(current, bureau, data.accounts));
  if (level !== 'certain') return level;
  // Another account on the current report that fits just as well makes the choice a guess.
  const rival = data.items.some(item => item.id !== current.id && item.creditReportId === current.creditReportId
    && !sameAccount(item, current, data.accounts) && item.creditAccountId !== null
    && compare(before, matchRow(item, bureau, data.accounts)) === 'certain');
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

/** Inquiries and personal information carry nothing that proves a re-import is the same entry, so a name only warns. */
export function matchNamedItem(priors: PriorItem[], item: { id: string; kind: string; name?: string; itemType?: string }): ItemMatch {
  const wanted = normalizeCreditor(item.name ?? '');
  const possible = wanted !== '' && priors.some(prior => prior.kind === item.kind && prior.id !== item.id
    && normalizeCreditor(prior.creditorName ?? '') === wanted
    && (!prior.itemType || !item.itemType || prior.itemType === item.itemType));
  return { level: possible ? 'uncertain' : null, priorIds: [] };
}
