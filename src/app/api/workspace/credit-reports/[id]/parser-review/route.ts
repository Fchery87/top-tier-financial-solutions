import { NextRequest, NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/db/client';
import { creditReports } from '@/db/schema';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { runPostImportBilling } from '@/lib/post-import-billing';

type RouteContext = { params: Promise<{ id: string }> };

const bodySchema = z.object({ decision: z.enum(['approve', 'reject']) });

export async function POST(request: NextRequest, context: RouteContext) {
  const user = await requireCapability('disputes:write');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'decision must be approve or reject' }, { status: 400 });

  const { id: reportId } = await context.params;
  const [report] = await db.select({ id: creditReports.id, parseStatus: creditReports.parseStatus }).from(creditReports).where(eq(creditReports.id, reportId)).limit(1);
  if (!report) return NextResponse.json({ error: 'Report not found' }, { status: 404 });
  if (parsed.data.decision === 'approve' && report.parseStatus !== 'completed') {
    return NextResponse.json({ error: 'Only a completed parse can be approved' }, { status: 409 });
  }

  const parserReviewStatus = parsed.data.decision === 'approve' ? 'approved' : 'rejected';
  await db.update(creditReports).set({ parserReviewStatus }).where(eq(creditReports.id, reportId));
  if (parsed.data.decision === 'approve') await runPostImportBilling({ reportId, now: new Date() });
  return NextResponse.json({ parser_review_status: parserReviewStatus });
}
