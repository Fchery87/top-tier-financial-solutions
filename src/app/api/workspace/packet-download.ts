import { NextResponse, type NextRequest } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { disputeRefusalResponse } from '@/lib/disputes/create-and-submit';
import { resolveConnector } from '@/lib/mail-dispatch';
import { downloadPackets } from '@/lib/mail-dispatch/store';
import { logServerEvent } from '@/lib/server-logger';
import { getRateLimitKey, sensitiveLimiter } from '@/lib/rate-limit';

export async function packetDownload(request: NextRequest, id: string, round: boolean) {
  const query = request.nextUrl.searchParams;
  const draft = query.get('draft') === 'true';
  const actor = await requireCapability('disputes:read');
  if (!actor || !await requireCapability('clients:read') || (!draft && !await requireCapability('disputes:write'))) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }
  if (request.headers.get('sec-fetch-site') === 'cross-site' || request.method !== 'GET') {
    return NextResponse.json({ error: 'Open the packet from the workspace' }, { status: 403 });
  }
  const connector = resolveConnector(query.get('connector') ?? query.get('connector_id') ?? undefined);
  if ('code' in connector) return NextResponse.json({ ...connector, error: 'Mail connector is unavailable' }, { status: 409 });
  const ids = query.getAll('dispute_id');
  if (ids.length > 50 || ids.some(value => !value || value.length > 128) || (ids.length && (!round || id !== 'selection'))) {
    return NextResponse.json({ error: 'Invalid round selection' }, { status: 400 });
  }
  const selection = round ? (ids.length ? { ids } : { cycleId: id }) : { ids: [id] };
  try {
    const rate = await sensitiveLimiter.limit(getRateLimitKey(request, actor.id));
    if (!rate.success) return NextResponse.json({ error: 'Too many downloads. Try again shortly.' }, { status: 429 });
    const response = await downloadPackets(selection, connector, draft, {
      actorUserId: actor.id, requestId: crypto.randomUUID(),
      route: round ? '/api/workspace/dispute-cycles/[id]/packets' : '/api/workspace/disputes/[id]/packet',
    });
    response.headers.set('Cache-Control', 'private, no-store');
    return response;
  } catch (error) {
    const refusal = error instanceof Response ? error : disputeRefusalResponse(error);
    if (refusal) return refusal;
    logServerEvent({ level: 'error', event: 'workspace.packet.download_failed' });
    return NextResponse.json({ error: 'Could not prepare PDF packet' }, { status: 500 });
  }
}
