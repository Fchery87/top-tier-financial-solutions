import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { cancelPending, markDeposited, markReturned, markSettled, type OutcomeResult } from '@/lib/payments/attempt-outcomes';
import { requestIp } from '@/app/api/workspace/billing/invoices/ledger-response';

type RouteContext = { params: Promise<{ id: string; attemptId: string }> };

const bodySchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('mark_deposited') }).strict(),
  z.object({ action: z.literal('mark_settled'), receivedAt: z.union([z.string().datetime({ offset: true }), z.string().regex(/^\d{4}-\d{2}-\d{2}$/)]).refine((value) => !Number.isNaN(Date.parse(value)), 'receivedAt must be a date') }).strict(),
  z.object({ action: z.literal('mark_returned'), returnCode: z.string().trim().min(1).max(40) }).strict(),
  z.object({ action: z.literal('cancel'), reason: z.string().trim().min(1).max(300), paperDestroyed: z.boolean().optional() }).strict(),
]);

export async function POST(request: NextRequest, context: RouteContext) {
  const user = await requireCapability('payments:record_outcome');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Invalid request' }, { status: 400 });

  const { id: clientId, attemptId } = await context.params;
  const actor = { actorUserId: user.id, ipAddress: requestIp(request.headers), now: new Date() };
  const base = { attemptId, clientId, ...actor };
  const body = parsed.data;

  let outcome: OutcomeResult;
  switch (body.action) {
    case 'mark_deposited': outcome = await markDeposited(base); break;
    case 'mark_settled': outcome = await markSettled({ ...base, receivedAt: new Date(body.receivedAt) }); break;
    case 'mark_returned': outcome = await markReturned({ ...base, returnCode: body.returnCode }); break;
    case 'cancel': outcome = await cancelPending({ ...base, reason: body.reason, paperDestroyed: body.paperDestroyed }); break;
  }

  if (outcome.result === 'rejected') {
    return NextResponse.json({ code: outcome.code, error: outcome.reason }, { status: outcome.code === 'NOT_FOUND' ? 404 : 409 });
  }
  return NextResponse.json({ ok: true });
}
