import { NextRequest, NextResponse } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { revokeTeamInvite } from '@/lib/invites/team-invite-store';
import { logServerEvent } from '@/lib/server-logger';

/** Revokes an open Team Invite so its link stops working. */
export async function DELETE(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const manager = await requireCapability('team:manage');
  if (!manager) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  const { id } = await params;
  try {
    const revoked = await revokeTeamInvite({ inviteId: id, actorUserId: manager.id, now: new Date() });
    if (!revoked) return NextResponse.json({ error: 'No open invite with that id', code: 'INVITE_NOT_OPEN' }, { status: 404 });
    return NextResponse.json({ revoked: true });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.team.invite.delete.error', error, actorUserId: manager.id });
    return NextResponse.json({ error: 'Failed to revoke the invite' }, { status: 500 });
  }
}
