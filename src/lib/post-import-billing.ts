import { and, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { creditReports, serviceEngagements } from '@/db/schema';
import { runDeletionDetection } from '@/lib/deletion-detection';
import { runReinsertionCheck } from '@/lib/reinsertion-check';
import { logServerEvent } from '@/lib/server-logger';

type ApprovedReport = { clientId: string; engagementId: string | null };

async function detectDeletions(reportId: string, report: ApprovedReport, now: Date): Promise<void> {
  let engagementId = report.engagementId;
  if (!engagementId) {
    // Imports do not stamp an engagement, so use the client's one active Credit Restoration engagement.
    const active = await db
      .select({ id: serviceEngagements.id })
      .from(serviceEngagements)
      .where(and(
        eq(serviceEngagements.clientId, report.clientId),
        eq(serviceEngagements.serviceType, 'credit_restoration'),
        eq(serviceEngagements.status, 'active'),
      ));
    if (active.length !== 1) {
      logServerEvent({
        level: 'warn',
        event: 'post_import_billing_engagement_unresolved',
        resourceType: 'credit_report',
        resourceId: reportId,
        metadata: { activeEngagements: active.length },
      });
      return;
    }
    engagementId = active[0].id;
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
