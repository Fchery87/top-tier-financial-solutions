import { NextRequest, NextResponse } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { logServerEvent } from '@/lib/server-logger';
import { rateLimited } from '@/lib/rate-limit-middleware';
import { sensitiveLimiter } from '@/lib/rate-limit';
import { buildCfpbPacket, CfpbPacketRefusedError } from '@/lib/cfpb-packets/store';

async function postHandler(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const adminUser = await requireCapability('disputes:read');
  if (!adminUser) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  const { id } = await context.params;
  try {
    const result = await buildCfpbPacket(id, {
      actorUserId: adminUser.id,
      route: '/api/workspace/disputes/[id]/cfpb-packet',
      requestId: crypto.randomUUID(),
    });
    return NextResponse.json({ packet: result.packet });
  } catch (error) {
    if (error instanceof CfpbPacketRefusedError) {
      return NextResponse.json({ error: error.message, code: error.code, reason: error.reason }, { status: 409 });
    }
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.disputes.cfpb_packet.post.error', error });
    return NextResponse.json({ error: 'Could not prepare CFPB complaint packet' }, { status: 500 });
  }
}

export const POST = rateLimited(sensitiveLimiter)(postHandler);
