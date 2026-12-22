import { NextRequest, NextResponse } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { loadDisputeCycle } from '@/lib/next-round-store';
import { logServerEvent } from '@/lib/server-logger';

type Params = { params: Promise<{ id: string }> };

/**
 * One dispute cycle with its next-round entries, for the dispute wizard prefill
 * (`/workspace/disputes/wizard?client=<id>&cycle=<cycleId>`). The wizard checks the client and
 * status; letter generation checks them again on the server.
 */
export async function GET(_request: NextRequest, { params }: Params) {
  const adminUser = await requireCapability('disputes:read');
  if (!adminUser) return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  const { id } = await params;

  try {
    const cycle = await loadDisputeCycle(id);
    if (!cycle) return NextResponse.json({ error: 'Round list not found', code: 'NOT_FOUND' }, { status: 404 });
    return NextResponse.json({
      id: cycle.id,
      status: cycle.status,
      clientId: cycle.clientId,
      cycleNumber: cycle.cycleNumber,
      client: cycle.client,
      items: cycle.selection.map((entry) => ({
        negativeItemId: entry.negativeItemId,
        itemKind: entry.itemKind,
        itemId: entry.itemId,
        bureaus: entry.bureaus,
        reasonCode: entry.reasonCode,
        reasonText: entry.reasonText,
        evidenceDocumentIds: entry.evidenceDocumentIds,
      })),
    });
  } catch {
    // Drizzle errors echo query parameters; log only the target.
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.dispute_cycles.id.get.error', resourceType: 'dispute_cycle', resourceId: id });
    return NextResponse.json({ error: 'Failed to load the round list' }, { status: 500 });
  }
}
