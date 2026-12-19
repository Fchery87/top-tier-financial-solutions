import { NextRequest, NextResponse } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/db/client';
import { creditReports } from '@/db/schema';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { engagementBelongsToClient } from '@/lib/client-fee-terms-store';
import { runDeletionDetection } from '@/lib/deletion-detection';
import { refuseUnreliableEvidence } from '@/lib/billing-evidence';

type RouteContext = { params: Promise<{ id: string }> };

const bodySchema = z.object({ engagementId: z.string().min(1), reportId: z.string().min(1) });

export async function POST(request: NextRequest, context: RouteContext) {
  const user = await requireCapability('billing:client');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'engagementId and reportId are required' }, { status: 400 });

  const { id: clientId } = await context.params;
  const { engagementId, reportId } = parsed.data;
  if (!(await engagementBelongsToClient(engagementId, clientId))) {
    return NextResponse.json({ code: 'ENGAGEMENT_NOT_FOUND', error: 'Engagement not found for this client' }, { status: 404 });
  }
  const [report] = await db
    .select({ id: creditReports.id })
    .from(creditReports)
    .where(and(eq(creditReports.id, reportId), eq(creditReports.clientId, clientId)))
    .limit(1);
  if (!report) return NextResponse.json({ code: 'REPORT_NOT_FOUND', error: 'Report not found for this client' }, { status: 404 });

  const outcome = await runDeletionDetection({ engagementId, proofReportId: reportId, now: new Date() }).catch(refuseUnreliableEvidence);
  if (outcome.result === 'rejected') return NextResponse.json({ code: outcome.code, error: outcome.error }, { status: outcome.status });
  if (outcome.result === 'skipped') {
    return NextResponse.json({ code: outcome.reason.toUpperCase(), error: `Detection skipped: ${outcome.reason}` }, { status: 409 });
  }
  return NextResponse.json({ created: outcome.created, skipped: outcome.plan.skipped });
}
