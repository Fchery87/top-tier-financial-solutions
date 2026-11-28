import { and, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { creditReports, serviceEngagements } from '@/db/schema';
import { runDeletionDetection } from '@/lib/deletion-detection';
import { runReinsertionCheck } from '@/lib/reinsertion-check';
import { logServerEvent } from '@/lib/server-logger';

/** Runs after a report is approved. Never throws, so an import or approval is never undone by billing. */
export async function runPostImportBilling(input: { reportId: string; now: Date }): Promise<void> {
  try {
    const [report] = await db
      .select({
        clientId: creditReports.clientId,
        engagementId: creditReports.serviceEngagementId,
        reviewStatus: creditReports.parserReviewStatus,
      })
      .from(creditReports)
      .where(eq(creditReports.id, input.reportId))
      .limit(1);
    if (!report || report.reviewStatus !== 'approved') return;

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
          resourceId: input.reportId,
          metadata: { activeEngagements: active.length },
        });
        return;
      }
      engagementId = active[0].id;
    }
    await runDeletionDetection({ engagementId, proofReportId: input.reportId, now: input.now });
    // Billed deletions back on this report are flagged for staff; nothing is reversed automatically.
    await runReinsertionCheck({ engagementId, reportId: input.reportId, now: input.now });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'post_import_billing_failed', resourceType: 'credit_report', resourceId: input.reportId, error });
  }
}
