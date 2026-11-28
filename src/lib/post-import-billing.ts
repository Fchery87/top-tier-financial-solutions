import { eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { creditReports } from '@/db/schema';
import { runDeletionDetection } from '@/lib/deletion-detection';
import { logServerEvent } from '@/lib/server-logger';

/** Runs after a report is approved. Never throws, so an import or approval is never undone by billing. */
export async function runPostImportBilling(input: { reportId: string; now: Date }): Promise<void> {
  try {
    const [report] = await db
      .select({ engagementId: creditReports.serviceEngagementId, reviewStatus: creditReports.parserReviewStatus })
      .from(creditReports)
      .where(eq(creditReports.id, input.reportId))
      .limit(1);
    if (!report?.engagementId || report.reviewStatus !== 'approved') return;
    await runDeletionDetection({ engagementId: report.engagementId, proofReportId: input.reportId, now: input.now });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'post_import_billing_failed', resourceType: 'credit_report', resourceId: input.reportId, error });
  }
}
