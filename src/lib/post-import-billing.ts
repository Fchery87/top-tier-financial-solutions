import { eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { creditReports } from '@/db/schema';
import { runDeletionDetection } from '@/lib/deletion-detection';
import { runReinsertionCheck } from '@/lib/reinsertion-check';
import { resolveActiveRestorationEngagement } from '@/lib/credit-report-engagement';
import { logServerEvent } from '@/lib/server-logger';

type ApprovedReport = { clientId: string; engagementId: string | null };

async function detectDeletions(reportId: string, report: ApprovedReport, now: Date): Promise<void> {
  let engagementId = report.engagementId;
  if (!engagementId) {
    // Reports imported before engagements were stamped have none, so use the client's one active Credit Restoration engagement.
    const resolved = await resolveActiveRestorationEngagement(report.clientId);
    if (!resolved.engagementId) {
      logServerEvent({
        level: 'warn',
        event: 'post_import_billing_engagement_unresolved',
        resourceType: 'credit_report',
        resourceId: reportId,
        metadata: { activeEngagements: resolved.activeCount },
      });
      return;
    }
    engagementId = resolved.engagementId;
  }
  await runDeletionDetection({ engagementId, proofReportId: reportId, now });
}

/**
 * Runs after a report is approved. Never throws, so an import or approval is never undone by billing.
 * Detection and the reinsertion check fail independently: billed deletions are checked for every
 * client charge, even when no active engagement resolves (a finished engagement still has a window).
 */
export async function runPostImportBilling(input: { reportId: string; now: Date }): Promise<void> {
  let report: (ApprovedReport & { reviewStatus: string | null }) | undefined;
  try {
    [report] = await db
      .select({
        clientId: creditReports.clientId,
        engagementId: creditReports.serviceEngagementId,
        reviewStatus: creditReports.parserReviewStatus,
      })
      .from(creditReports)
      .where(eq(creditReports.id, input.reportId))
      .limit(1);
  } catch (error) {
    logServerEvent({ level: 'error', event: 'post_import_billing_failed', resourceType: 'credit_report', resourceId: input.reportId, error });
    return;
  }
  if (!report || report.reviewStatus !== 'approved') return;

  try {
    await detectDeletions(input.reportId, report, input.now);
  } catch (error) {
    logServerEvent({ level: 'error', event: 'post_import_billing_failed', resourceType: 'credit_report', resourceId: input.reportId, error });
  }

  try {
    // Billed deletions back on this report are flagged for staff; nothing is reversed automatically.
    await runReinsertionCheck({ reportId: input.reportId, now: input.now });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'post_import_reinsertion_check_failed', resourceType: 'credit_report', resourceId: input.reportId, error });
  }
}
