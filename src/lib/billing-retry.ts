import { randomUUID } from 'crypto';
import { and, asc, eq, isNull, lt, ne, or } from 'drizzle-orm';
import { db } from '@/db/client';
import { creditReports, paymentAuditLog } from '@/db/schema';
import { APPROVAL_PENDING, BILLING_PENDING, PROCESSING_STALE_MS, releaseReportClaim } from '@/lib/credit-report-claim';
import { otherHeldReports } from '@/lib/report-hold';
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
    const waiting = await db.select({ id: creditReports.id }).from(creditReports).where(and(isPending(approved.clientId), ne(creditReports.id, approvedReportId)))
      .orderBy(asc(creditReports.reportDate), asc(creditReports.uploadedAt));
    for (const { id } of waiting) await retryOne(id, approved.clientId, approvedReportId);
  } catch (error) {
    logServerEvent({ level: 'error', event: 'billing_retry_after_approval_failed', resourceType: 'credit_report', resourceId: approvedReportId, error });
  }
}

const isPending = (clientId: string) => and(
  eq(creditReports.clientId, clientId),
  eq(creditReports.parseStatus, 'completed'),
  eq(creditReports.parserReviewStatus, 'approved'),
  eq(creditReports.parseError, BILLING_PENDING),
);

/**
 * For a report whose own checks just ended as pending. The report it waited on may have been approved while this one was
 * still claimed, when the retry above had to pass it by, so with nothing held any more the checks run once again.
 */
export async function finishPendingBilling(reportId: string): Promise<'retry' | undefined> {
  try {
    const [report] = await db.select({ clientId: creditReports.clientId }).from(creditReports)
      .where(eq(creditReports.id, reportId)).limit(1);
    if (!report || await waitsOnHeldReport(reportId, report.clientId)) return 'retry';
    return retryOne(reportId, report.clientId, null);
  } catch (error) {
    logServerEvent({ level: 'error', event: 'billing_retry_after_approval_failed', resourceType: 'credit_report', resourceId: reportId, error });
    return 'retry';
  }
}

async function waitsOnHeldReport(reportId: string, clientId: string): Promise<boolean> {
  const reports = await db.select({ id: creditReports.id, parserReviewStatus: creditReports.parserReviewStatus, rawData: creditReports.rawData, parseStatus: creditReports.parseStatus, parseError: creditReports.parseError })
    .from(creditReports).where(eq(creditReports.clientId, clientId));
  // An approved original still being read in cannot be cited yet, and its own approval ends with a retry.
  return otherHeldReports(reportId, reports).length > 0
    || reports.some((other) => other.id !== reportId && other.parseStatus === 'processing' && other.parseError === APPROVAL_PENDING);
}

/** Enough for approvals that overlap one another; a report that fails for another reason must not loop. */
const MAX_RUNS = 3;

/**
 * Runs one report's pending checks. 'retry' unless they are finished. While this holds the claim, an approval that would
 * have retried the report passes it by, so after each release it looks again: a report still held will retry it later,
 * and with none held nothing else would.
 */
async function retryOne(reportId: string, clientId: string, approvedReportId: string | null): Promise<'retry' | undefined> {
  try {
    for (let run = 1; ; run += 1) {
      const claimedAt = new Date();
      if (!await claimPending(reportId, clientId, approvedReportId, claimedAt)) return await isFinished(reportId) ? undefined : 'retry';
      const outcome = await runPostImportBilling({ reportId, now: new Date(), claimedAt });
      await releaseReportClaim(reportId, claimedAt, outcome);
      if (!outcome) return undefined;
      if (run === MAX_RUNS || await waitsOnHeldReport(reportId, clientId)) return 'retry';
    }
  } catch (error) {
    logServerEvent({ level: 'error', event: 'billing_retry_after_approval_failed', resourceType: 'credit_report', resourceId: reportId, error });
    return 'retry';
  }
}

async function claimPending(reportId: string, clientId: string, approvedReportId: string | null, claimedAt: Date): Promise<boolean> {
  return db.transaction(async (tx) => {
    const rows = await tx.update(creditReports).set({ parseStartedAt: claimedAt }).where(and(
      eq(creditReports.id, reportId),
      isPending(clientId),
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
}

/** The claim also fails when another run finished the checks first; that is done, not pending. */
async function isFinished(reportId: string): Promise<boolean> {
  const [report] = await db.select({
    parseStatus: creditReports.parseStatus, parserReviewStatus: creditReports.parserReviewStatus,
    parseError: creditReports.parseError, parseStartedAt: creditReports.parseStartedAt,
  }).from(creditReports).where(eq(creditReports.id, reportId)).limit(1);
  return report?.parseStatus === 'completed' && report.parserReviewStatus === 'approved' && !report.parseError && !report.parseStartedAt;
}
