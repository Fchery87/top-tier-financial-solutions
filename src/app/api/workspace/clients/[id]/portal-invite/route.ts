import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { issuePortalInvite, loadPortalAccess, revokePortalInvites } from '@/lib/invites/portal-invite-store';
import { sendInviteEmail } from '@/lib/invites/invite-email';
import { inviteLink } from '@/lib/invites/tokens';
import { sensitiveLimiter } from '@/lib/rate-limit';
import { rateLimited } from '@/lib/rate-limit-middleware';
import { readJsonBody, validationErrorResponse } from '@/lib/request-validation';
import { logServerEvent } from '@/lib/server-logger';

type Params = { params: Promise<{ id: string }> };

// The invite is always bound to the client's email on file; the body cannot choose another address.
const issueSchema = z.object({ send_email: z.boolean().optional() }).strict();

const iso = (value: Date | null) => (value ? value.toISOString() : null);

/** Portal access for the Agreements tab: whether an account is linked, and recent invites (never tokens). */
export async function GET(_request: NextRequest, { params }: Params) {
  const staff = await requireCapability('clients:read');
  if (!staff) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  const { id: clientId } = await params;
  try {
    const access = await loadPortalAccess(clientId, new Date());
    if (!access) return NextResponse.json({ error: 'Client not found' }, { status: 404 });
    return NextResponse.json({
      linked: access.linked,
      archived: access.archived,
      invites: access.invites.map((invite) => ({
        id: invite.id,
        state: invite.state,
        created_at: iso(invite.createdAt),
        expires_at: iso(invite.expiresAt),
        used_at: iso(invite.usedAt),
        revoked_at: iso(invite.revokedAt),
      })),
    });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.clients.portal_invite.get.error', error, resourceType: 'client', resourceId: clientId });
    return NextResponse.json({ error: 'Failed to load portal access' }, { status: 500 });
  }
}

/** Invite to Portal, or Resend: issues a new 7-day single-use invite and revokes the open one. */
export const POST = rateLimited(sensitiveLimiter)(async (request: NextRequest, { params }: Params) => {
  const staff = await requireCapability('clients:write');
  if (!staff) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  const { id: clientId } = await params;

  const parsed = await readJsonBody(request, issueSchema);
  if (parsed.kind === 'malformed_json') return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  if (parsed.kind === 'invalid_payload') return validationErrorResponse(parsed);

  try {
    const result = await issuePortalInvite({ clientId, actorUserId: staff.id, now: new Date() });
    if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
    const link = inviteLink('portal', result.token);
    const emailSent = parsed.data.send_email
      ? await sendInviteEmail({ to: result.email, kind: 'portal', link, expiresAt: result.expiresAt, clientId })
      : false;
    // The link is returned once so staff can copy it; it is not stored or logged anywhere.
    return NextResponse.json({
      invite_id: result.inviteId,
      expires_at: result.expiresAt.toISOString(),
      invite_url: link,
      email_sent: emailSent,
    }, { status: 201, headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.clients.portal_invite.post.error', error, resourceType: 'client', resourceId: clientId, actorUserId: staff.id });
    return NextResponse.json({ error: 'Failed to create the invite' }, { status: 500 });
  }
});

/** Revoke: closes the client's open invite so its link stops working. */
export async function DELETE(_request: NextRequest, { params }: Params) {
  const staff = await requireCapability('clients:write');
  if (!staff) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  const { id: clientId } = await params;
  try {
    const revoked = await revokePortalInvites({ clientId, actorUserId: staff.id, now: new Date() });
    return NextResponse.json({ revoked });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.clients.portal_invite.delete.error', error, resourceType: 'client', resourceId: clientId, actorUserId: staff.id });
    return NextResponse.json({ error: 'Failed to revoke the invite' }, { status: 500 });
  }
}
