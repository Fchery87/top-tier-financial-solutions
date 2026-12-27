/**
 * Backfill per-bureau tradeline fields (ADR 0005) for reports in an active Service Engagement,
 * or in none (reports saved before engagements existed). Closed and superseded engagements
 * are left alone.
 *
 * Re-parses each stored report file and fills the date of first delinquency, removal date,
 * original creditor, last payment, last activity, tradeline key and bureau on the existing
 * credit_accounts rows. It never deletes or recreates rows, so negative items, dispute
 * links and parser review approvals are untouched. A report that fails to parse is logged
 * and skipped.
 *
 * Dry run (default): npx tsx --conditions=react-server scripts/backfill-tradeline-bureau-records.ts
 * Write changes:     npx tsx --conditions=react-server scripts/backfill-tradeline-bureau-records.ts --apply
 */

import { and, eq, isNull, or } from 'drizzle-orm';
import { db } from '../db/client';
import { creditAccounts, creditReports, serviceEngagements } from '../db/schema';
import { parseStoredCreditReport } from '../src/lib/credit-analysis';
import { decryptCreditAccountData, encryptCreditAccountData } from '../src/lib/db-encryption';
import { planTradelineBackfill } from '../src/lib/tradeline-backfill';

/** Parser and database errors can quote report text or query values, so only a code or class name is printed. */
function errorLabel(error: unknown): string {
  for (const candidate of [error, error instanceof Error ? error.cause : null]) {
    const code = typeof candidate === 'object' && candidate !== null && 'code' in candidate ? candidate.code : null;
    if (typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code)) return code;
  }
  return error instanceof Error ? error.constructor.name : 'unknown error';
}

async function backfill(apply: boolean) {
  const reports = await db
    .select({ id: creditReports.id, fileUrl: creditReports.fileUrl, fileType: creditReports.fileType, bureau: creditReports.bureau })
    .from(creditReports)
    .leftJoin(serviceEngagements, eq(creditReports.serviceEngagementId, serviceEngagements.id))
    .where(and(
      eq(creditReports.parseStatus, 'completed'),
      or(eq(serviceEngagements.status, 'active'), isNull(creditReports.serviceEngagementId)),
    ));

  console.log(`${apply ? 'Applying' : 'Dry run'}: ${reports.length} reports`);
  let rowsUpdated = 0;
  let failed = 0;

  for (const report of reports) {
    try {
      const parsed = await parseStoredCreditReport(report);
      const rows = (await db
        .select({ id: creditAccounts.id, bureau: creditAccounts.bureau, creditorName: creditAccounts.creditorName, accountNumber: creditAccounts.accountNumber })
        .from(creditAccounts)
        .where(eq(creditAccounts.creditReportId, report.id)))
        .map(row => {
          const decrypted = decryptCreditAccountData(row as unknown as Record<string, unknown>);
          return {
            ...row,
            creditorName: String(decrypted.creditorName),
            accountNumber: typeof decrypted.accountNumber === 'string' ? decrypted.accountNumber : row.accountNumber,
          };
        });

      const updates = planTradelineBackfill({ reportId: report.id, reportBureau: report.bureau, rows, parsedAccounts: parsed.accounts });
      console.log(`report ${report.id}: ${updates.length} of ${rows.length} rows to fill`);

      if (apply) {
        for (const update of updates) {
          await db.update(creditAccounts).set(encryptCreditAccountData(update.set) as typeof update.set).where(eq(creditAccounts.id, update.id));
        }
      }
      rowsUpdated += updates.length;
    } catch (error) {
      failed += 1;
      console.error(`report ${report.id}: skipped, ${errorLabel(error)}`);
    }
  }

  console.log(`${apply ? 'Updated' : 'Would update'} ${rowsUpdated} rows; ${failed} reports skipped`);
}

backfill(process.argv.includes('--apply'))
  .then(() => process.exit(0))
  .catch(error => {
    console.error(`Backfill failed: ${errorLabel(error)}`);
    process.exit(1);
  });
