import { randomUUID } from 'crypto';
import { and, asc, eq, isNull, lt, ne, or } from 'drizzle-orm';
import { db } from '@/db/client';
import { creditReports, paymentAuditLog } from '@/db/schema';
import { BILLING_PENDING, PROCESSING_STALE_MS, releaseReportClaim } from '@/lib/credit-report-claim';
import { runPostImportBilling } from '@/lib/post-import-billing';
import { logServerEvent } from '@/lib/server-logger';

/**
 * A newer report's billing checks stay pending while the original report of a dispute is held for review. Once that
 * original report is approved, nothing else looks at the newer one again, so run its checks here.
 *
 * Each report is claimed first, so this never runs beside another pipeline on the same report. Charges are unique per
 * account and bureau, so running the checks again creates nothing twice. Never throws: the approval that led here
 * has already committed, and a report that still cannot finish stays pending with its retry button.
 */
export async function retryBillingWaitingOn(approvedReportId: string): Promise<void> {
  try {
    const [approved] = await db.select({ clientId: creditReports.clientId }).from(creditReports)
      .where(eq(creditReports.id, approvedReportId)).limit(1);
    if (!approved) return;
    const pending = and(
      eq(creditReports.clientId, approved.clientId),
      ne(creditReports.id, approvedReportId),
      eq(creditReports.parseStatus, 'completed'),
      eq(creditReports.parserReviewStatus, 'approved'),
      eq(creditReports.parseError, BILLING_PENDING),
    );
    // Oldest first: a removal is proven by the first report that shows it.
    const waiting = await db.select({ id: creditReports.id }).from(creditReports).where(pending)
      .orderBy(asc(creditReports.reportDate), asc(creditReports.uploadedAt));
    for (const { id } of waiting) await retryOne(id, approved.clientId, approvedReportId, pending);
  } catch (error) {
    logServerEvent({ level: 'error', event: 'billing_retry_after_approval_failed', resourceType: 'credit_report', resourceId: approvedReportId, error });
  }
}

async function retryOne(reportId: string, clientId: string, approvedReportId: string, pending: ReturnType<typeof and>): Promise<void> {
  try {
    const claimedAt = new Date();
    const claimed = await db.transaction(async (tx) => {
      const rows = await tx.update(creditReports).set({ parseStartedAt: claimedAt }).where(and(
        eq(creditReports.id, reportId),
        pending,
        or(isNull(creditReports.parseStartedAt), lt(creditReports.parseStartedAt, new Date(claimedAt.getTime() - PROCESSING_STALE_MS))),
      )).returning({ id: creditReports.id });
      if (rows.length === 0) return false;
      await tx.insert(paymentAuditLog).values({
        id: randomUUID(), clientId, action: 'post_import_billing_retried',
        details: JSON.stringify({ credit_report_id: reportId, after_approval_of: approvedReportId }),
        performedById: null, createdAt: claimedAt,
      });
      return true;
    });
    if (!claimed) return;
    const outcome = await runPostImportBilling({ reportId, now: new Date(), claimedAt });
    await releaseReportClaim(reportId, claimedAt, outcome);
  } catch (error) {
    logServerEvent({ level: 'error', event: 'billing_retry_after_approval_failed', resourceType: 'credit_report', resourceId: reportId, error });
  }
}
