import { NextRequest, NextResponse } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { releaseAuditReport } from '@/lib/audit-report-release';
import { requestIp } from '@/app/api/workspace/billing/invoices/ledger-response';

type RouteContext = { params: Promise<{ id: string }> };

/** Staff release a draft audit report to the client and record the audit delivery. */
export async function POST(request: NextRequest, context: RouteContext) {
  const user = await requireCapability('clients:write');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));

  const { id: reportId } = await context.params;
  const outcome = await releaseAuditReport({
    reportId,
    actorUserId: user.id,
    ipAddress: requestIp(request.headers),
    now: new Date(),
  });
  if (outcome.result === 'rejected') {
    return NextResponse.json({ code: outcome.code, error: outcome.error }, { status: outcome.status });
  }
  return NextResponse.json({ status: 'released', services_rendered_event_id: outcome.servicesRenderedEventId });
}
