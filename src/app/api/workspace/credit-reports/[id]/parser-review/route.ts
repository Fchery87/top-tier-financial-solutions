import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { reviewParserReport } from '@/lib/parser-review-store';
import { runPostImportBilling } from '@/lib/post-import-billing';

type RouteContext = { params: Promise<{ id: string }> };

const bodySchema = z.object({ decision: z.enum(['approve', 'reject']) });

export async function POST(request: NextRequest, context: RouteContext) {
  const user = await requireCapability('disputes:write');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'decision must be approve or reject' }, { status: 400 });

  const { id: reportId } = await context.params;
  const outcome = await reviewParserReport({ reportId, decision: parsed.data.decision, actorUserId: user.id, now: new Date() });
  if (outcome.result === 'rejected') return NextResponse.json({ code: outcome.code, error: outcome.error }, { status: outcome.status });
  if (parsed.data.decision === 'approve') await runPostImportBilling({ reportId, now: new Date() });
  return NextResponse.json({ parser_review_status: outcome.parserReviewStatus });
}
