import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requestIp } from '@/app/api/workspace/billing/invoices/ledger-response';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { engagementBelongsToClient } from '@/lib/client-fee-terms-store';
import { runBackfillDetection } from '@/lib/deletion-detection';
import { refuseUnreliableEvidence } from '@/lib/billing-evidence';

type RouteContext = { params: Promise<{ id: string }> };

const bodySchema = z.object({ engagementId: z.string().min(1) });

export async function POST(request: NextRequest, context: RouteContext) {
  const user = await requireCapability('billing:client');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'engagementId is required' }, { status: 400 });

  const { id: clientId } = await context.params;
  const { engagementId } = parsed.data;
  if (!(await engagementBelongsToClient(engagementId, clientId))) {
    return NextResponse.json({ code: 'ENGAGEMENT_NOT_FOUND', error: 'Engagement not found for this client' }, { status: 404 });
  }

  const outcome = await runBackfillDetection({ engagementId, clientId, actorUserId: user.id, ipAddress: requestIp(request.headers), now: new Date() }).catch(refuseUnreliableEvidence);
  if (outcome.result === 'rejected') return NextResponse.json({ code: outcome.code, error: outcome.error }, { status: outcome.status });
  if (outcome.result === 'skipped') {
    return NextResponse.json({ code: outcome.reason.toUpperCase(), error: `Backfill skipped: ${outcome.reason}` }, { status: 409 });
  }
  return NextResponse.json({ created: outcome.created, skipped: outcome.skipped });
}
