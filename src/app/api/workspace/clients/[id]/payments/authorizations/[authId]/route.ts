import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { revokeBankAuthorization } from '@/lib/payments/authorization-store';
import { requestIp } from '@/app/api/workspace/billing/invoices/ledger-response';

type RouteContext = { params: Promise<{ id: string; authId: string }> };

export async function DELETE(request: NextRequest, context: RouteContext) {
  const user = await requireCapability('payments:record_outcome');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));

  const parsed = z.object({ reason: z.string().trim().min(3).max(300) }).safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'A reason is required' }, { status: 400 });

  const { id: clientId, authId } = await context.params;
  const outcome = await revokeBankAuthorization({
    authorizationId: authId,
    clientId,
    by: 'staff',
    reason: parsed.data.reason,
    actorUserId: user.id,
    ipAddress: requestIp(request.headers),
    now: new Date(),
  });
  if (outcome.result === 'not_active') return NextResponse.json({ error: 'That authorization is not active' }, { status: 409 });
  return NextResponse.json({ revoked: true });
}
