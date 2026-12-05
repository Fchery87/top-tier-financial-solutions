import { cache } from 'react';
import { desc, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { creditAccounts, creditReports, negativeItems } from '@/db/schema';
import { decryptCreditAccountData, decryptNegativeItemData } from '@/lib/db-encryption';
import { gridComparisonFor, type GridComparison, type ReportData } from '@/lib/report-comparison';

type ItemRow = ReportData['negativeItems'][number];
type AccountRow = ReportData['accounts'][number];

async function reportData(report: ReportData['report']): Promise<ReportData> {
  const [items, accounts] = await Promise.all([
    db.select().from(negativeItems).where(eq(negativeItems.creditReportId, report.id)),
    db.select().from(creditAccounts).where(eq(creditAccounts.creditReportId, report.id)),
  ]);
  // Creditor names may be encrypted at rest; compare on plaintext.
  return {
    report,
    negativeItems: items.map((row) => decryptNegativeItemData(row as unknown as Record<string, unknown>) as unknown as ItemRow),
    accounts: accounts.map((row) => decryptCreditAccountData(row as unknown as Record<string, unknown>) as unknown as AccountRow),
  };
}

/**
 * "Compare with previous" for the bureau grid: the client's report against the completed
 * report uploaded just before it, behind the same parser-approval gate as the compare-reports route.
 */
export const loadGridComparison = cache(async (clientId: string, reportId: string): Promise<GridComparison> => {
  const reports = await db
    .select()
    .from(creditReports)
    .where(eq(creditReports.clientId, clientId))
    .orderBy(desc(creditReports.uploadedAt));
  const index = reports.findIndex((report) => report.id === reportId);
  const previous = index < 0 ? undefined : reports.slice(index + 1).find((report) => report.parseStatus === 'completed');
  if (!previous) return { status: 'no_previous' };
  const [older, newer] = await Promise.all([reportData(previous), reportData(reports[index])]);
  return gridComparisonFor(older, newer);
});
