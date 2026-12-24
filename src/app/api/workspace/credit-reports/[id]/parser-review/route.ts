import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { analyzeCreditReport } from '@/lib/credit-analysis';
import { reviewParserReport } from '@/lib/parser-review-store';
import { ReparseConflict } from '@/lib/report-reparse';
import { releaseReportClaim, ReportBusyError } from '@/lib/credit-report-claim';
import { runPostImportBilling } from '@/lib/post-import-billing';
import { finishPendingBilling, retryBillingWaitingOn } from '@/lib/billing-retry';
import { logServerEvent } from '@/lib/server-logger';

type RouteContext = { params: Promise<{ id: string }> };

const bodySchema = z.object({ decision: z.enum(['approve', 'reject']) });

export async function POST(request: NextRequest, context: RouteContext) {
  const user = await requireCapability('disputes:write');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'decision must be approve or reject' }, { status: 400 });

  const { id: reportId } = await context.params;
  // The claim time: the store writes it as parse_started_at, and the pipeline releases the lock by it.
  const now = new Date();
  let outcome: Awaited<ReturnType<typeof reviewParserReport>>;
  try {
    outcome = await reviewParserReport({ reportId, decision: parsed.data.decision, actorUserId: user.id, now });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.credit.reports.id.parser.review.error', error });
    return NextResponse.json({ error: 'Failed to record the parser review' }, { status: 500 });
  }
  if (outcome.result === 'rejected') return NextResponse.json({ code: outcome.code, error: outcome.error }, { status: outcome.status });

  let pending: 'retry' | undefined;
  if (parsed.data.decision === 'approve') {
    if (outcome.transitioned) {
      // The report waited for review with only its accounts saved. Run the whole pipeline once: it ends with
      // post-import billing, so the route must not run billing again. The store already claimed the report.
      try {
        pending = await analyzeCreditReport(reportId, { reviewDecision: 'approved', claimed: true, claimedAt: now });
      } catch (error) {
        if (error instanceof ReportBusyError) {
          return NextResponse.json({ code: 'REPORT_PROCESSING', error: 'Another run took over this report. Refresh to check its status.' }, { status: 409 });
        }
        if (error instanceof ReparseConflict) {
          return NextResponse.json({ code: error.code, error: error.message }, { status: 409 });
        }
        logServerEvent({ level: 'error', event: 'server.app.api.workspace.credit.reports.id.parser.review.ingest.error', error });
        return NextResponse.json({ code: 'INGESTION_FAILED', error: 'The report was approved but could not be fully processed. Re-parse it to try again.' }, { status: 500 });
      }
    } else if (outcome.changed || outcome.resumed) {
      // A previously rejected report was approved again; its data is already ingested.
      try {
        pending = await runPostImportBilling({ reportId, now: new Date(), claimedAt: now });
        await releaseReportClaim(reportId, now, pending);
        // Also on a resumed approval: the run that approved this report may have stopped before it got here.
        await retryBillingWaitingOn(reportId);
        if (pending) pending = await finishPendingBilling(reportId);
      } catch (error) {
        if (error instanceof ReportBusyError) return NextResponse.json({ code: 'REPORT_PROCESSING', error: 'Another run took over this report.' }, { status: 409 });
        logServerEvent({ level: 'error', event: 'post_import_billing_failed', resourceId: reportId, error });
        return NextResponse.json({ error: 'Could not complete billing checks' }, { status: 500 });
      }
    }
  }
  return NextResponse.json({ parser_review_status: outcome.parserReviewStatus, ...(pending ? { billing_pending: true } : {}) });
}
