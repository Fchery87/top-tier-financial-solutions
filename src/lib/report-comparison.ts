import type { creditAccounts, creditReports, negativeItems, CorrectionField } from '@/db/schema';
import { SPECIFIC_BUREAUS, type SpecificBureau } from '@/lib/credit-report-normalization/types';
import { canonicalBureau, groupAcrossBureaus, normalizeCreditor, numberUnreadable, openedAt, reportCoversBureau, tradelineMatchKey } from '@/lib/tradeline-matching';

type Account = typeof creditAccounts.$inferSelect;
type Item = typeof negativeItems.$inferSelect & { correctedFields?: CorrectionField[] };
export interface ReportData {
  report: typeof creditReports.$inferSelect;
  accounts: Account[];
  negativeItems: Item[];
}

export interface PullComparisonNegativeItem {
  id: string;
  creditorName: string;
  itemType: string;
  bureau: string | null;
  amount?: number | null;
  status?: string | null;
  identity?: string;
}

export interface PullComparisonInput {
  olderNegativeItems: PullComparisonNegativeItem[];
  newerNegativeItems: PullComparisonNegativeItem[];
}

function itemKey(item: PullComparisonNegativeItem) {
  return JSON.stringify([item.identity ?? normalizeCreditor(item.creditorName), item.itemType, item.bureau]);
}

// Duplicate candidates on either side are ambiguous, never evidence of a change.
function uniqueIndex<T>(rows: T[], key: (row: T) => string) {
  const index = new Map<string, T | null>();
  for (const row of rows) {
    const id = key(row);
    index.set(id, index.has(id) ? null : row);
  }
  return index;
}

function changedFields(older: PullComparisonNegativeItem, newer: PullComparisonNegativeItem) {
  const fields: string[] = [];

  if ((older.amount ?? null) !== (newer.amount ?? null)) fields.push('amount');
  if ((older.status ?? null) !== (newer.status ?? null)) fields.push('status');

  return fields;
}

/**
 * Rows left out because their report lists more than one that reads the same. The larger side counts, and an item listed
 * at several bureaus counts once.
 */
function ambiguousRows<T extends { id: string }>(older: T[], newer: T[], key: (row: T) => string): number {
  const group = (rows: T[]) => rows.reduce((groups, row) => groups.set(key(row), [...(groups.get(key(row)) ?? []), row.id]), new Map<string, string[]>());
  const [before, after] = [group(older), group(newer)];
  const alike = new Set<string>();
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const [was, is] = [before.get(id) ?? [], after.get(id) ?? []];
    const larger = is.length > was.length ? is : was;
    if (larger.length > 1) larger.forEach(row => alike.add(row));
  }
  return alike.size;
}

export function compareCreditReportPulls(input: PullComparisonInput) {
  const newerByKey = uniqueIndex(input.newerNegativeItems, itemKey);
  const olderByKey = uniqueIndex(input.olderNegativeItems, itemKey);

  const deleted = [];
  const updated = [];
  const unchanged = [];
  const added = [];

  for (const [key, older] of olderByKey) {
    const newer = newerByKey.get(key);
    if (!older || newer === null) continue;
    if (!newer) {
      deleted.push({ olderId: older.id, creditorName: older.creditorName, itemType: older.itemType, bureau: older.bureau });
      continue;
    }

    const fields = changedFields(older, newer);
    if (fields.length > 0) {
      updated.push({ olderId: older.id, newerId: newer.id, creditorName: older.creditorName, itemType: older.itemType, bureau: older.bureau, changedFields: fields });
    } else {
      unchanged.push({ olderId: older.id, newerId: newer.id, creditorName: older.creditorName, itemType: older.itemType, bureau: older.bureau });
    }
  }

  for (const [key, newer] of newerByKey) {
    if (newer && !olderByKey.has(key)) {
      added.push({ newerId: newer.id, creditorName: newer.creditorName, itemType: newer.itemType, bureau: newer.bureau });
    }
  }

  return { deleted, updated, unchanged, added };
}

type ReviewInput = { report?: { parserReviewStatus?: string | null; parseStatus?: string | null } | null; negativeItems?: Item[] };

export function reviewReportPulls(older: ReviewInput, newer: ReviewInput) {
  const approved = [older, newer].every(({ report }) => report?.parserReviewStatus === 'approved' && report.parseStatus === 'completed');
  return { approved, code: approved ? null : 'CREDIT_REPORT_PULL_REVIEW_REQUIRED' };
}

// tradelineKey is scoped to one file. It groups debt within that pull, but
// cannot identify a tradeline across different files.
function identity(row: Account) {
  return tradelineMatchKey({ ...row, tradelineKey: null }) ??
    JSON.stringify([normalizeCreditor(row.creditorName), row.accountType, row.accountNumber?.trim() || null]);
}

/** What is left to recognise an account by without its number: the month opened, or the creditor when there is none. */
const slot = (row: Account) => openedAt('opened', row) ?? `creditor|${normalizeCreditor(row.creditorName)}`;

/** The account an item reports at a bureau: that bureau's own row of the linked account, else the linked row. */
function accountAt(data: ReportData, item: Item, bureau: SpecificBureau): Account | undefined {
  const linked = item.creditAccountId ? data.accounts.find(row => row.id === item.creditAccountId) : undefined;
  return (linked?.tradelineKey && linked.bureau !== bureau
    ? data.accounts.find(row => row.tradelineKey === linked.tradelineKey && row.bureau === bureau) : undefined) ?? linked;
}

/**
 * An account whose number cannot be read could be any of its bureau and month in either report, so none of those is
 * compared. Else one account would read as removed and added, or two would read as one.
 */
function unsureOf(...pulls: ReportData[]) {
  const at = (row: Account, bureau: string | null) => `${bureau}|${slot(row)}`;
  const own = (row: Account) => at(row, canonicalBureau(row.bureau));
  const rows = new Set(pulls.flatMap(data => data.accounts).filter(numberUnreadable).map(own));
  // An item can stand on such a row at a bureau that has no row of its own. That leaves its items there unsure, not the
  // accounts: the bureau's own rows can still be read.
  const items = new Set(rows);
  for (const data of pulls) {
    for (const item of data.negativeItems) for (const bureau of SPECIFIC_BUREAUS) {
      const account = present(item, bureau) ? accountAt(data, item, bureau) : undefined;
      if (account && numberUnreadable(account)) items.add(at(account, bureau));
    }
  }
  return {
    account: (row: Account) => rows.has(own(row)),
    itemOn: (row: Account, bureau: SpecificBureau) => items.has(at(row, bureau)),
  };
}

/** How many rows were left out for that reason. The larger side counts, as in ambiguousRows. */
const leftOut = (older: Array<{ id: string }>, newer: Array<{ id: string }>) => Math.max(new Set(older.map(row => row.id)).size, new Set(newer.map(row => row.id)).size);

function present(row: Item, bureau: SpecificBureau) {
  const flags = { transunion: row.onTransunion, experian: row.onExperian, equifax: row.onEquifax };
  if (Object.values(flags).some(Boolean) || row.correctedFields?.some(field => field.startsWith('on_'))) return !!flags[bureau];
  return canonicalBureau(row.bureau) === bureau;
}

function covers(data: ReportData, bureau: SpecificBureau) {
  const scope = canonicalBureau(data.report.bureau ?? 'combined');
  if (scope !== 'combined' && scope !== bureau) return false;
  return reportCoversBureau(scope, bureau, data.accounts) || data.negativeItems.some(item => present(item, bureau));
}

/** An item placed at a bureau its own report does not cover, such as one staff added by hand. */
const outsideScope = (data: ReportData, bureau: SpecificBureau) => !covers(data, bureau) && data.negativeItems.some(item => present(item, bureau));

/**
 * Bureaus only one of the two reports shows anything for, or where a report lists an item it does not cover. The rows missing from the other were all removed, never read
 * (an empty or failed parse, a cleared bureau flag) or never part of that report, so no change is claimed there.
 */
function unknownCoverage(older: ReportData, newer: ReportData): SpecificBureau[] {
  return SPECIFIC_BUREAUS.filter(bureau => covers(older, bureau) !== covers(newer, bureau)
    || outsideScope(older, bureau) || outsideScope(newer, bureau));
}

/** Items that name no bureau at all. One whose flags staff cleared is not counted: they said where it is not. */
function unplacedItems(...pulls: ReportData[]): number {
  return pulls.flatMap(data => data.negativeItems).filter(item => !SPECIFIC_BUREAUS.some(bureau => present(item, bureau))
    && !item.correctedFields?.some(field => field.startsWith('on_'))).length;
}

function facts(data: ReportData, other: ReportData, unsure: ReturnType<typeof unsureOf>) {
  const result: PullComparisonNegativeItem[] = [];
  const unsureItems: PullComparisonNegativeItem[] = [];
  for (const row of data.negativeItems) {
    const statuses = { transunion: row.transunionStatus, experian: row.experianStatus, equifax: row.equifaxStatus };
    for (const bureau of SPECIFIC_BUREAUS) {
      if (!present(row, bureau)) continue;
      if (!covers(data, bureau) || !covers(other, bureau)) continue;
      const account = accountAt(data, row, bureau);
      (account && unsure.itemOn(account, bureau) ? unsureItems : result).push({ id: row.id, creditorName: row.creditorName, itemType: row.itemType, amount: row.amount,
        bureau, status: statuses[bureau], identity: account ? identity(account) : undefined });
    }
  }
  return { result, unsureItems };
}

function debt(rows: Account[]) {
  // Use the largest reported balance for a shared tradeline; never add the
  // three balances together. Keep the actual bureau totals alongside it.
  const counted = new Set<string>();
  let total = 0;
  for (const group of groupAcrossBureaus(rows)) {
    const members = [...group.values()];
    members.forEach(row => counted.add(row.id));
    total += Math.max(...members.map(row => row.balance ?? 0));
  }
  for (const row of rows) if (!counted.has(row.id)) total += row.balance ?? 0;
  return total;
}

const accountKey = (row: Account) => JSON.stringify([canonicalBureau(row.bureau), identity(row)]);

function accountChanges(from: ReportData, to: ReportData, coverage: ReportData) {
  const key = accountKey;
  const prior = uniqueIndex(from.accounts, key);
  const changes: Account[] = [];
  for (const [id, row] of uniqueIndex(to.accounts, key)) {
    if (!row || prior.has(id)) continue;
    const bureau = SPECIFIC_BUREAUS.find(b => b === canonicalBureau(row.bureau));
    if (!bureau || covers(coverage, bureau)) changes.push(row);
  }
  return changes;
}

function displayItem(row: Item, bureau: string | null) {
  return { id: row.id, creditor_name: row.creditorName, item_type: row.itemType, amount: row.amount,
    bureau, risk_severity: row.riskSeverity || 'medium' };
}

function changes(older: ReportData, newer: ReportData) {
  const unsure = unsureOf(older, newer);
  const [was, is] = [facts(older, newer, unsure), facts(newer, older, unsure)];
  const [before, after] = [was.result, is.result];
  const sure = (data: ReportData): ReportData => ({ ...data, accounts: data.accounts.filter(row => !unsure.account(row)) });
  const [from, to] = [sure(older), sure(newer)];
  const items = compareCreditReportPulls({ olderNegativeItems: before, newerNegativeItems: after });
  return { ...items, 
    ambiguousItems: ambiguousRows(before, after, itemKey) + leftOut(was.unsureItems, is.unsureItems),
    ambiguousAccounts: ambiguousRows(from.accounts, to.accounts, accountKey) + leftOut(older.accounts.filter(unsure.account), newer.accounts.filter(unsure.account)),
    // Which bureaus a report covers is still read from every row it has.
    newAccounts: accountChanges(from, to, older), removedAccounts: accountChanges(to, from, newer) };
}

export function compareReportData(older: ReportData, newer: ReportData) {
  const diff = changes(older, newer);
  const oldItems = new Map(older.negativeItems.map(row => [row.id, row]));
  const newItems = new Map(newer.negativeItems.map(row => [row.id, row]));
  const removed = diff.deleted.map(item => displayItem(oldItems.get(item.olderId)!, item.bureau));
  const added = diff.added.map(item => displayItem(newItems.get(item.newerId)!, item.bureau));
  const label = (row: Account) => [normalizeCreditor(row.creditorName), row.accountType || 'unknown', canonicalBureau(row.bureau)].filter(Boolean).join('|');
  const balance = (data: ReportData, bureau: SpecificBureau) => data.accounts.reduce((sum, row) =>
    sum + (canonicalBureau(row.bureau) === bureau ? row.balance ?? 0 : 0), 0);
  return {
    coverage_unknown: unknownCoverage(older, newer), unplaced_items: unplacedItems(older, newer),
    ambiguous_items: diff.ambiguousItems, ambiguous_accounts: diff.ambiguousAccounts,
    items_removed: removed, items_removed_count: removed.length,
    items_added: added, items_added_count: added.length,
    accounts_removed: diff.removedAccounts.map(label), accounts_added: diff.newAccounts.map(label),
    // An ungrouped account with an unreadable number may be another bureau's copy of a debt already counted.
    debt_change: [...older.accounts, ...newer.accounts].some(row => numberUnreadable(row) && !row.tradelineKey) ? null : debt(newer.accounts) - debt(older.accounts),
    debt_change_by_bureau: Object.fromEntries(SPECIFIC_BUREAUS.map(bureau => [bureau,
      covers(older, bureau) && covers(newer, bureau) ? balance(newer, bureau) - balance(older, bureau) : null])),
    older_total_negative_items: older.negativeItems.length, newer_total_negative_items: newer.negativeItems.length,
    older_total_accounts: older.accounts.length, newer_total_accounts: newer.accounts.length,
    summary: { is_improvement: removed.length > added.length, net_items_removed: removed.length - added.length, has_wins: removed.length > 0 },
  };
}

export type GridComparison =
  | { status: 'compared'; previousReportId: string; newCount: number; removedCount: number; changedCount: number;
      newItemIds: string[]; changedItemIds: string[]; newAccountRowIds: string[]; coverageUnknown: SpecificBureau[]; unplacedItems: number; ambiguousItems: number; ambiguousAccounts: number }
  | { status: 'review_required'; previousReportId: string }
  | { status: 'no_previous' };

export function gridComparisonFor(older: ReportData, newer: ReportData): GridComparison {
  if (!reviewReportPulls(older, newer).approved) return { status: 'review_required', previousReportId: older.report.id };
  const diff = changes(older, newer);
  return {
    status: 'compared', previousReportId: older.report.id,
    newCount: diff.added.length, removedCount: diff.deleted.length, changedCount: diff.updated.length,
    newItemIds: [...new Set(diff.added.map(row => row.newerId))],
    changedItemIds: [...new Set(diff.updated.map(row => row.newerId))],
    newAccountRowIds: diff.newAccounts.map(row => row.id),
    coverageUnknown: unknownCoverage(older, newer),
    unplacedItems: unplacedItems(older, newer),
    ambiguousItems: diff.ambiguousItems, ambiguousAccounts: diff.ambiguousAccounts,
  };
}
