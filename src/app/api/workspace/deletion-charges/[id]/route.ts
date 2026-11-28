import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { reviewCharge } from '@/lib/deletion-charge-store';
import { requestIp } from '@/app/api/workspace/billing/invoices/ledger-response';

type RouteContext = { params: Promise<{ id: string }> };

const bodySchema = z.object({
  clientId: z.string().min(1),
  action: z.enum(['verify', 'reject']),
  reason: z.string().max(2000).nullish(),
  acknowledgedFlag: z.boolean().optional(),
});

export async function PATCH(request: NextRequest, context: RouteContext) {
  const user = await requireCapability('billing:client');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'clientId and a valid action are required' }, { status: 400 });

  const { id: chargeId } = await context.params;
  const outcome = await reviewCharge({
    chargeId,
    clientId: parsed.data.clientId,
    action: parsed.data.action,
    reason: parsed.data.reason ?? null,
    acknowledgedFlag: parsed.data.acknowledgedFlag === true,
    actorUserId: user.id,
    ipAddress: requestIp(request.headers),
    now: new Date(),
  });
  if (outcome.result === 'rejected') return NextResponse.json({ code: outcome.code, error: outcome.error }, { status: outcome.status });
  return NextResponse.json({ status: outcome.status, roundReady: outcome.roundReady });
}
