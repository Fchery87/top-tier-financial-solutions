import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getPortalSessionUser } from '@/lib/portal-session';
import { findPortalClientId } from '@/lib/portal/client';
import { cancelAgreementByClient, CLIENT_CANCELLATION_CLOSURE_REASON } from '@/lib/client-agreements/cancel-store';
import type { ClientCancellationRefusal } from '@/lib/client-agreements/cancellation-window';
import { onAgreementCancelled } from '@/lib/client-requests/hooks';
import { readJsonBody } from '@/lib/request-validation';
import { sensitiveLimiter } from '@/lib/rate-limit';
import { rateLimited } from '@/lib/rate-limit-middleware';
import { logServerEvent } from '@/lib/server-logger';

const cancelSchema = z.object({ agreement_id: z.string().trim().min(1).max(128) }).strict();

const REFUSAL_COPY: Record<ClientCancellationRefusal, string> = {
  window_closed: 'The 3-business-day cancellation window for this agreement has ended. Please message our team if you want to stop service.',
  not_signed: 'This agreement has not been signed, so there is nothing to cancel.',
  already_cancelled: 'This agreement is already cancelled.',
};

// POST - The client cancels their own signed agreement inside the CROA Cancellation Window.
async function postHandler(request: NextRequest) {
  const user = await getPortalSessionUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const parsed = await readJsonBody(request, cancelSchema);
  if (parsed.kind !== 'valid') return NextResponse.json({ error: 'Invalid request payload' }, { status: 400 });

  try {
    const clientId = await findPortalClientId(user.id);
    if (!clientId) return NextResponse.json({ error: 'Agreement not found' }, { status: 404 });

    const outcome = await cancelAgreementByClient({
      clientId,
      agreementId: parsed.data.agreement_id,
      actorUserId: user.id,
      now: new Date(),
    });
    if (outcome.result === 'not_found') return NextResponse.json({ error: 'Agreement not found' }, { status: 404 });
    if (outcome.result === 'refused') {
      return NextResponse.json({ error: REFUSAL_COPY[outcome.reason], code: outcome.reason }, { status: 409 });
    }

    // After the commit; the hook logs its own failure and never fails the cancellation.
    await onAgreementCancelled(clientId, outcome.cancelledAt);

    return NextResponse.json({
      status: 'cancelled',
      cancelled_at: outcome.cancelledAt.toISOString(),
      closure_reason: CLIENT_CANCELLATION_CLOSURE_REASON,
      closed_engagement_count: outcome.closedEngagementIds.length,
    });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.portal.agreement.cancel.error', error });
    return NextResponse.json({ error: 'Failed to cancel agreement' }, { status: 500 });
  }
}

export const POST = rateLimited(sensitiveLimiter)(postHandler);
