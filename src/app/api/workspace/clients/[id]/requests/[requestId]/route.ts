import { NextRequest, NextResponse } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { cancelRequest } from '@/lib/client-requests/store';
import { logServerEvent } from '@/lib/server-logger';

type RouteContext = { params: Promise<{ id: string; requestId: string }> };

/** Cancels a waiting request. The store only matches a request of the client in the URL. */
export async function DELETE(_request: NextRequest, context: RouteContext) {
  const adminUser = await requireCapability('clients:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }
  const { id, requestId } = await context.params;

  try {
    const outcome = await cancelRequest({ clientId: id, requestId, actorUserId: adminUser.id, now: new Date() });
    if (outcome.result === 'not_found') {
      return NextResponse.json({ error: 'Request not found' }, { status: 404 });
    }
    if (outcome.result === 'not_waiting') {
      return NextResponse.json({ error: `This request is already ${outcome.status}`, code: 'REQUEST_CLOSED' }, { status: 409 });
    }
    return NextResponse.json({ id: requestId, status: 'cancelled' });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.clients.requests.cancel.error', error });
    return NextResponse.json({ error: 'Failed to cancel request' }, { status: 500 });
  }
}
