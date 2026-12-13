import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { collectInvoice } from '@/lib/payments/collect-invoice';
import { requestIp } from '@/app/api/workspace/billing/invoices/ledger-response';
import { sensitiveLimiter } from '@/lib/rate-limit';
import { rateLimited } from '@/lib/rate-limit-middleware';

type RouteContext = { params: Promise<{ id: string }> };

// .strict(): a caller can never name the amount to charge. The charge is always the invoice's exact live balance;
// expectedAmountCents is only the figure the staff member confirmed, and a mismatch refuses AMOUNT_CHANGED.
const bodySchema = z.object({
  invoiceId: z.string().min(1),
  method: z.enum(['ach', 'demand_draft']),
  expectedAmountCents: z.number().int().positive(),
}).strict();

async function postHandler(request: NextRequest, context: RouteContext) {
  const user = await requireCapability('payments:collect');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'invoiceId, a method and the confirmed amount are required' }, { status: 400 });

  const { id: clientId } = await context.params;
  const outcome = await collectInvoice({
    invoiceId: parsed.data.invoiceId,
    clientId,
    method: parsed.data.method,
    expectedAmountCents: parsed.data.expectedAmountCents,
    actorUserId: user.id,
    ipAddress: requestIp(request.headers),
    now: new Date(),
  });
  if (outcome.result === 'refused') {
    return NextResponse.json({ code: outcome.code, error: outcome.reason }, { status: outcome.code === 'NOT_FOUND' ? 404 : 409 });
  }
  return NextResponse.json(
    { attempt_id: outcome.attemptId, amount_cents: outcome.amountCents, hold_until: outcome.holdUntil.toISOString() },
    { status: 201 },
  );
}

export const POST = rateLimited(sensitiveLimiter)(postHandler);
