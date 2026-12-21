import { NextRequest, NextResponse } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { logServerEvent } from '@/lib/server-logger';
import { rateLimited } from '@/lib/rate-limit-middleware';
import { sensitiveLimiter } from '@/lib/rate-limit';
import { buildCfpbPacket } from '@/lib/cfpb-packets/store';
import { cfpbRefusalResponse } from '@/lib/cfpb-packets/refusal';

async function postHandler(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  // The packet carries the client's name and records, as the mail packet routes do.
  const adminUser = await requireCapability('disputes:read');
  if (!adminUser || !await requireCapability('clients:read')) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  const { id } = await context.params;
  try {
    const result = await buildCfpbPacket(id, {
      actorUserId: adminUser.id,
      route: '/api/workspace/disputes/[id]/cfpb-packet',
      requestId: crypto.randomUUID(),
    });
    return NextResponse.json({ packet: result.packet });
  } catch (error) {
    const refusal = cfpbRefusalResponse(error);
    if (refusal) return refusal;
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.disputes.cfpb_packet.post.error', error });
    return NextResponse.json({ error: 'Could not prepare CFPB complaint packet' }, { status: 500 });
  }
}

export const POST = rateLimited(sensitiveLimiter)(postHandler);
