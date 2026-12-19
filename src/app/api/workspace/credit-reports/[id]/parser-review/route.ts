import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { analyzeCreditReport } from '@/lib/credit-analysis';
import { reviewParserReport } from '@/lib/parser-review-store';
import { ReparseConflict } from '@/lib/report-reparse';
import { releaseReportClaim } from '@/lib/credit-report-claim';
import { runPostImportBilling } from '@/lib/post-import-billing';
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

  if (parsed.data.decision === 'approve') {
    if (outcome.transitioned) {
      // The report waited for review with only its accounts saved. Run the whole pipeline once: it ends with
      // post-import billing, so the route must not run billing again. The store already claimed the report.
      try {
        await analyzeCreditReport(reportId, { reviewDecision: 'approved', claimed: true, claimedAt: now });
      } catch (error) {
        if (error instanceof ReparseConflict) {
          return NextResponse.json({ code: 'REPARSE_CONFLICT', error: 'Existing items could not be matched safely. Review the report before retrying.' }, { status: 409 });
        }
        logServerEvent({ level: 'error', event: 'server.app.api.workspace.credit.reports.id.parser.review.ingest.error', error });
        return NextResponse.json({ code: 'INGESTION_FAILED', error: 'The report was approved but could not be fully processed. Re-parse it to try again.' }, { status: 500 });
      }
    } else if (outcome.changed) {
      // A previously rejected report was approved again; its data is already ingested.
      try {
        await runPostImportBilling({ reportId, now: new Date(), claimedAt: now });
      } finally {
        await releaseReportClaim(reportId, now);
      }
    }
  }
  return NextResponse.json({ parser_review_status: outcome.parserReviewStatus });
}
