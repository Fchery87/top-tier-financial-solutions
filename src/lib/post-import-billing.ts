import { and, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { creditReports, serviceEngagements } from '@/db/schema';
import { runDeletionDetection } from '@/lib/deletion-detection';
import { runReinsertionCheck } from '@/lib/reinsertion-check';
import { resolveActiveRestorationEngagement } from '@/lib/credit-report-engagement';
import { logServerEvent } from '@/lib/server-logger';

type ApprovedReport = { clientId: string; engagementId: string | null };

/** Resolves 'deferred' when a disputed item could not be checked yet, so billing must stay pending. */
async function detectDeletions(reportId: string, report: ApprovedReport, now: Date, claimedAt?: Date): Promise<'deferred' | undefined> {
  let engagementId = report.engagementId;
  if (engagementId) {
    // The stamp was true at import; billing re-verifies it now, so a cancelled or closed engagement is never billed.
    const [stillActive] = await db
      .select({ id: serviceEngagements.id })
      .from(serviceEngagements)
      .where(and(
        eq(serviceEngagements.id, engagementId),
        eq(serviceEngagements.clientId, report.clientId),
        eq(serviceEngagements.serviceType, 'credit_restoration'),
        eq(serviceEngagements.status, 'active'),
      ))
      .limit(1);
    if (!stillActive) {
      logServerEvent({
        level: 'warn',
        event: 'stamp_inactive_fallback',
        resourceType: 'credit_report',
        resourceId: reportId,
        metadata: { stampedEngagementId: engagementId },
      });
      engagementId = null;
    }
  }
  if (!engagementId) {
    // No stamp (reports imported before engagements were stamped) or a stamp that is no longer active:
    // use the client's one active Credit Restoration engagement.
    const resolved = await resolveActiveRestorationEngagement(report.clientId);
    if (!resolved.engagementId) {
      logServerEvent({
        level: 'warn',
        event: 'post_import_billing_engagement_unresolved',
        resourceType: 'credit_report',
        resourceId: reportId,
        metadata: { activeEngagements: resolved.activeCount },
      });
      return undefined;
    }
    engagementId = resolved.engagementId;
  }
  const outcome = await runDeletionDetection({ engagementId, proofReportId: reportId, now, claimedAt });
  // A disputed item with no send date cannot be checked and is not retried here (staff must record the date). Say so
  // in the log, with a count only, so the skip is not silent on this path, including when billing is also deferred.
  const missingSendDate = outcome?.result === 'ran' ? new Set(outcome.plan.skipped.filter((skip) => skip.reason === 'missing_send_date').map((skip) => skip.negativeItemId)).size : 0;
  if (missingSendDate > 0) {
    logServerEvent({
      level: 'warn',
      event: 'post_import_billing_missing_send_date',
      resourceType: 'credit_report',
      resourceId: reportId,
      metadata: { skippedItems: missingSendDate },
    });
  }
  let pending = false;
  // A baseline held for review is skipped, and an approved baseline is never re-checked against this proof
  // report afterwards: keep billing pending so a retry after approval detects it. Not an error.
  if (outcome?.result === 'ran' && outcome.plan.skipped.some((skip) => skip.reason === 'baseline_report_under_review')) {
    logServerEvent({ level: 'warn', event: 'post_import_billing_deferred', resourceType: 'credit_report', resourceId: reportId });
    pending = true;
  }
  // A removed item whose earlier rejection reason cannot be read is not billed. Billing stays pending so a retry can
  // check it once the saved reason is readable again, instead of the charge being lost without a word.
  if (outcome?.result === 'ran' && outcome.plan.skipped.some((skip) => skip.reason === 'billing_evidence_unreadable')) {
    logServerEvent({ level: 'warn', event: 'post_import_billing_evidence_unreadable', resourceType: 'credit_report', resourceId: reportId });
    pending = true;
  }
  return pending ? 'deferred' : undefined;
}

/**
 * Runs after a report is approved. Never throws, so an import or approval is never undone by billing.
 * Detection and the reinsertion check fail independently: billed deletions are checked for every
 * client charge, even when no active engagement resolves (a finished engagement still has a window).
 */
export async function runPostImportBilling(input: { reportId: string; now: Date; claimedAt?: Date }): Promise<'retry' | undefined> {
  let retry = false;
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
    return 'retry';
  }
  if (!report || report.reviewStatus !== 'approved') return 'retry';

  try {
    if (await detectDeletions(input.reportId, report, input.now, input.claimedAt) === 'deferred') retry = true;
  } catch (error) {
    retry = true;
    logServerEvent({ level: 'error', event: 'post_import_billing_failed', resourceType: 'credit_report', resourceId: input.reportId, error });
  }

  try {
    // Billed deletions back on this report are flagged for staff; nothing is reversed automatically.
    await runReinsertionCheck(input);
  } catch (error) {
    retry = true;
    logServerEvent({ level: 'error', event: 'post_import_reinsertion_check_failed', resourceType: 'credit_report', resourceId: input.reportId, error });
  }
  return retry ? 'retry' : undefined;
}
