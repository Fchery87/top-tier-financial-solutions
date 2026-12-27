import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { resolveReinsertion, type ResolveReinsertionResult } from '@/lib/reinsertion-check';
import { noEncryptedInput, PLAIN_TEXT_INPUT_ERROR } from '@/lib/request-validation';
import { requestIp } from '@/app/api/workspace/billing/invoices/ledger-response';

type RouteContext = { params: Promise<{ id: string }> };

const bodySchema = z.object({
  clientId: z.string().min(1),
  action: z.enum(['confirm', 'dismiss', 'settle_by_refund']),
  refundPaymentId: z.string().min(1).optional(),
  reason: noEncryptedInput(z.string().max(2000).nullish()),
});

type RefusalCode = Extract<ResolveReinsertionResult, { result: 'rejected' }>['code'];

const STATUS: Record<RefusalCode, number> = {
  CHARGE_NOT_FOUND: 404,
  NOT_FLAGGED: 409,
  INVOICE_UNPAID_VOID_FIRST: 409,
  REFUND_NOT_FOUND: 400,
  NOT_REVERSED: 409,
  REFUND_INSUFFICIENT: 409,
  REFUND_NOT_ELIGIBLE: 409,
};

/** Staff resolve a reinsertion flag: confirm it, dismiss it, or settle the resulting credit by refund. */
export async function POST(request: NextRequest, context: RouteContext) {
  const user = await requireCapability('billing:client');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    const encryptedIssue = parsed.error.issues.find((issue) => issue.message === PLAIN_TEXT_INPUT_ERROR);
    return NextResponse.json({ error: encryptedIssue ? PLAIN_TEXT_INPUT_ERROR : 'clientId and a valid action are required' }, { status: 400 });
  }
  const reason = parsed.data.reason?.trim() || undefined;
  if (parsed.data.action === 'dismiss' && !reason) {
    return NextResponse.json({ code: 'REASON_REQUIRED', error: 'Give a reason for dismissing the reinsertion flag' }, { status: 400 });
  }

  const { id: chargeId } = await context.params;
  const outcome = await resolveReinsertion({
    chargeId,
    clientId: parsed.data.clientId,
    action: parsed.data.action,
    refundPaymentId: parsed.data.refundPaymentId,
    reason,
    actorUserId: user.id,
    ipAddress: requestIp(request.headers),
    now: new Date(),
  });
  if (outcome.result === 'rejected') {
    return NextResponse.json(
      { code: outcome.code, error: outcome.error, ...(outcome.invoiceId ? { invoice_id: outcome.invoiceId } : {}) },
      { status: STATUS[outcome.code] },
    );
  }
  return NextResponse.json({ status: outcome.status });
}
