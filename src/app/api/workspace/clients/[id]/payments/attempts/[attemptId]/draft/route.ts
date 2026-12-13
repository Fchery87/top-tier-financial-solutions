import { NextRequest, NextResponse } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { loadDraftPrintData, openDraftReveal } from '@/lib/payments/draft-print';
import { renderDraftHtml } from '@/lib/payments/draft-render';
import { requestIp } from '@/app/api/workspace/billing/invoices/ledger-response';
import { sensitiveLimiter } from '@/lib/rate-limit';
import { rateLimited } from '@/lib/rate-limit-middleware';

type RouteContext = { params: Promise<{ id: string; attemptId: string }> };

function refusalStatus(code: string): number {
  return code === 'NOT_FOUND' ? 404 : 409;
}

/** Opens the 15-minute print window. */
async function postHandler(request: NextRequest, context: RouteContext) {
  const user = await requireCapability('payments:reveal_bank_details');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  const { id: clientId, attemptId } = await context.params;
  const outcome = await openDraftReveal({ attemptId, clientId, actorUserId: user.id, ipAddress: requestIp(request.headers), now: new Date() });
  if (outcome.result === 'refused') return NextResponse.json({ code: outcome.code, error: outcome.reason }, { status: refusalStatus(outcome.code) });
  return NextResponse.json({ opened: true });
}

/** The print page. Never cached, never indexed. */
export async function GET(request: NextRequest, context: RouteContext) {
  const user = await requireCapability('payments:reveal_bank_details');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  const { id: clientId, attemptId } = await context.params;
  const outcome = await loadDraftPrintData({ attemptId, clientId, actorUserId: user.id, actorEmail: user.email, ipAddress: requestIp(request.headers), now: new Date() });
  if (outcome.result === 'refused') return NextResponse.json({ code: outcome.code, error: outcome.reason }, { status: refusalStatus(outcome.code) });
  return new Response(renderDraftHtml(outcome.data), {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store, max-age=0',
      'x-robots-tag': 'noindex, nofollow',
    },
  });
}

export const POST = rateLimited(sensitiveLimiter)(postHandler);
