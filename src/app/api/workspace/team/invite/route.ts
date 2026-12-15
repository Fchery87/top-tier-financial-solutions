import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { sendInviteEmail } from '@/lib/invites/invite-email';
import { canInviteTeamRole } from '@/lib/invites/rules';
import { issueTeamInvite, listTeamInvites } from '@/lib/invites/team-invite-store';
import { inviteLink } from '@/lib/invites/tokens';
import { sensitiveLimiter } from '@/lib/rate-limit';
import { rateLimited } from '@/lib/rate-limit-middleware';
import { readJsonBody, validationErrorResponse } from '@/lib/request-validation';
import { logServerEvent } from '@/lib/server-logger';

const inviteSchema = z.object({
  email: z.email().max(320),
  role: z.string().trim().min(1).max(50),
  send_email: z.boolean().optional(),
}).strict();

export async function GET() {
  const manager = await requireCapability('team:manage');
  if (!manager) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  try {
    const invites = await listTeamInvites(new Date());
    return NextResponse.json({
      invites: invites.map((invite) => ({
        id: invite.id,
        email: invite.email,
        role: invite.role,
        state: invite.state,
        created_at: invite.createdAt.toISOString(),
        expires_at: invite.expiresAt.toISOString(),
      })),
    });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.team.invite.get.error', error, actorUserId: manager.id });
    return NextResponse.json({ error: 'Failed to load invites' }, { status: 500 });
  }
}

/** Invite Team Member: a 7-day single-use link that creates a staff or admin account. Never super_admin. */
export const POST = rateLimited(sensitiveLimiter)(async (request: NextRequest) => {
  const manager = await requireCapability('team:manage');
  if (!manager) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));

  const parsed = await readJsonBody(request, inviteSchema);
  if (parsed.kind === 'malformed_json') return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  if (parsed.kind === 'invalid_payload') return validationErrorResponse(parsed);
  const { email, role, send_email: sendEmail } = parsed.data;

  // The inviter's role comes from the database (requireCapability), never from the request.
  if (!canInviteTeamRole(manager.role, role) || (role !== 'staff' && role !== 'admin')) {
    return NextResponse.json({ error: 'Invites can grant only the staff or admin role, never above your own.', code: 'ROLE_NOT_ALLOWED' }, { status: 403 });
  }

  try {
    const result = await issueTeamInvite({ email, role, actorUserId: manager.id, now: new Date() });
    if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
    const link = inviteLink('team', result.token);
    const emailSent = sendEmail ? await sendInviteEmail({ to: result.email, kind: 'team', link, expiresAt: result.expiresAt }) : false;
    return NextResponse.json({
      invite_id: result.inviteId,
      email: result.email,
      role: result.role,
      expires_at: result.expiresAt.toISOString(),
      invite_url: link,
      email_sent: emailSent,
    }, { status: 201, headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.team.invite.post.error', error, actorUserId: manager.id });
    return NextResponse.json({ error: 'Failed to create the invite' }, { status: 500 });
  }
});
