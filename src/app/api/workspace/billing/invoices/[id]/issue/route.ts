import { NextRequest, NextResponse } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { describeBlocker } from '@/lib/billing-readiness';
import { issueRoundInvoice } from '@/lib/round-invoice-store';
import { requestIp } from '../../ledger-response';

type RouteContext = { params: Promise<{ id: string }> };

/** Issues a draft round invoice. Issuing is the staff approval of the deletion claims on its lines. */
export async function POST(request: NextRequest, context: RouteContext) {
  const user = await requireCapability('billing:client');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));

  const { id: invoiceId } = await context.params;
  const outcome = await issueRoundInvoice({
    invoiceId,
    actorUserId: user.id,
    ipAddress: requestIp(request.headers),
    now: new Date(),
  });
  if (outcome.result === 'rejected') {
    return NextResponse.json({
      code: outcome.code,
      error: outcome.error,
      ...(outcome.blockers ? { blockers: outcome.blockers, messages: outcome.blockers.map(describeBlocker) } : {}),
    }, { status: outcome.status });
  }
  return NextResponse.json({ status: 'pending' });
}
