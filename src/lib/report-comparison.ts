import type { creditAccounts, creditReports, negativeItems } from '@/db/schema';
import { compareApprovedCreditReportPulls } from '@/lib/credit-report-pull-comparison';

/**
 * Comparing two of a client's report pulls. Pure: the compare-reports route and the reports
 * page load the rows and call these. No database imports, so client code can import the types.
 */

type NegativeItemRow = typeof negativeItems.$inferSelect;
type CreditAccountRow = typeof creditAccounts.$inferSelect;

export interface ReportData {
  report: typeof creditReports.$inferSelect;
  negativeItems: NegativeItemRow[];
  accounts: CreditAccountRow[];
}

type GateItem = Pick<NegativeItemRow, 'id' | 'creditorName' | 'itemType' | 'bureau' | 'amount' | 'experianStatus' | 'equifaxStatus' | 'transunionStatus'>;

const gateItem = (item: GateItem) => ({
  id: item.id,
  creditorName: item.creditorName,
  itemType: item.itemType,
  bureau: item.bureau,
  amount: item.amount,
  status: item.experianStatus || item.equifaxStatus || item.transunionStatus,
});

/** Both pulls must be parser-approved before they are compared. A missing report counts as not approved. */
export function reviewReportPulls(
  older: { report?: { parserReviewStatus: string | null } | null; negativeItems: GateItem[] },
  newer: { report?: { parserReviewStatus: string | null } | null; negativeItems: GateItem[] },
) {
  return compareApprovedCreditReportPulls({
    olderPull: { parserReviewStatus: older.report?.parserReviewStatus },
    newerPull: { parserReviewStatus: newer.report?.parserReviewStatus },
    olderNegativeItems: older.negativeItems.map(gateItem),
    newerNegativeItems: newer.negativeItems.map(gateItem),
  });
}

export function compareReportData(older: ReportData, newer: ReportData) {
  // Find removed negative items (WINS!)
  const removedItems: Array<{
    id: string;
    creditor_name: string;
    item_type: string;
    amount: number | null;
    bureau: string | null;
    risk_severity: string;
  }> = [];

  // Find new negative items (problems)
  const newItems: Array<{
    id: string;
    creditor_name: string;
    item_type: string;
    amount: number | null;
    bureau: string | null;
    risk_severity: string;
  }> = [];

  // Compare by creditor name + type + bureau (fuzzy match)
  const olderItemKeys = new Map(
    older.negativeItems.map(item => [
      normalizeItemKey(item.creditorName, item.itemType, item.bureau),
      item
    ])
  );

  const newerItemKeys = new Map(
    newer.negativeItems.map(item => [
      normalizeItemKey(item.creditorName, item.itemType, item.bureau),
      item
    ])
  );

  // Find removed (in older but not in newer = WIN!)
  for (const [key, item] of olderItemKeys) {
    if (!newerItemKeys.has(key)) {
      removedItems.push({
        id: item.id,
        creditor_name: item.creditorName,
        item_type: item.itemType,
        amount: item.amount,
        bureau: item.bureau,
        risk_severity: item.riskSeverity || 'medium',
      });
    }
  }

  // Find new items (in newer but not in older)
  for (const [key, item] of newerItemKeys) {
    if (!olderItemKeys.has(key)) {
      newItems.push({
        id: item.id,
        creditor_name: item.creditorName,
        item_type: item.itemType,
        amount: item.amount,
        bureau: item.bureau,
        risk_severity: item.riskSeverity || 'medium',
      });
    }
  }

  // Account changes
  const accountsRemoved: string[] = [];
  const accountsAdded: string[] = [];

  const olderAccountKeys = new Set(
    older.accounts.map(a => normalizeAccountKey(a.creditorName, a.accountType))
  );

  const newerAccountKeys = new Set(
    newer.accounts.map(a => normalizeAccountKey(a.creditorName, a.accountType))
  );

  for (const key of olderAccountKeys) {
    if (!newerAccountKeys.has(key)) {
      accountsRemoved.push(key);
    }
  }

  for (const key of newerAccountKeys) {
    if (!olderAccountKeys.has(key)) {
      accountsAdded.push(key);
    }
  }

  // Calculate debt changes
  const olderTotalDebt = older.accounts.reduce((sum, a) => sum + (a.balance || 0), 0);
  const newerTotalDebt = newer.accounts.reduce((sum, a) => sum + (a.balance || 0), 0);

  return {
    items_removed: removedItems,
    items_removed_count: removedItems.length,
    items_added: newItems,
    items_added_count: newItems.length,
    accounts_removed: accountsRemoved,
    accounts_added: accountsAdded,
    debt_change: newerTotalDebt - olderTotalDebt,
    older_total_negative_items: older.negativeItems.length,
    newer_total_negative_items: newer.negativeItems.length,
    older_total_accounts: older.accounts.length,
    newer_total_accounts: newer.accounts.length,
    summary: {
      is_improvement: removedItems.length > newItems.length,
      net_items_removed: removedItems.length - newItems.length,
      has_wins: removedItems.length > 0,
    },
  };
}

function normalizeItemKey(creditorName: string, itemType: string, bureau: string | null): string {
  return `${creditorName.toLowerCase().trim()}|${itemType}|${bureau || 'unknown'}`;
}

function normalizeAccountKey(creditorName: string, accountType: string | null): string {
  return `${creditorName.toLowerCase().trim()}|${accountType || 'unknown'}`;
}

/**
 * "Compare with previous" on the bureau grid. Badges match the newer report's negative item ids
 * and credit account row ids, which are the grid rows' member ids.
 */
export type GridComparison =
  | {
    status: 'compared';
    previousReportId: string;
    newCount: number;
    removedCount: number;
    changedCount: number;
    newItemIds: string[];
    changedItemIds: string[];
    newAccountRowIds: string[];
  }
  | { status: 'review_required'; previousReportId: string }
  | { status: 'no_previous' };

export function gridComparisonFor(older: ReportData, newer: ReportData): GridComparison {
  const gate = reviewReportPulls(older, newer);
  if (!gate.approved || !gate.comparison) return { status: 'review_required', previousReportId: older.report.id };
  const comparison = compareReportData(older, newer);
  const olderAccountKeys = new Set(older.accounts.map((account) => normalizeAccountKey(account.creditorName, account.accountType)));
  return {
    status: 'compared',
    previousReportId: older.report.id,
    newCount: comparison.items_added_count,
    removedCount: comparison.items_removed_count,
    changedCount: gate.comparison.updated.length,
    newItemIds: comparison.items_added.map((item) => item.id),
    changedItemIds: gate.comparison.updated.map((item) => item.newerId),
    newAccountRowIds: newer.accounts
      .filter((account) => !olderAccountKeys.has(normalizeAccountKey(account.creditorName, account.accountType)))
      .map((account) => account.id),
  };
}
