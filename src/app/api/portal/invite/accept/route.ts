import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { acceptPortalInvite } from '@/lib/invites/portal-invite-store';
import { MAX_INVITE_PASSWORD_LENGTH, MIN_INVITE_PASSWORD_LENGTH } from '@/lib/invites/credential-account';
import { authLimiter } from '@/lib/rate-limit';
import { rateLimited } from '@/lib/rate-limit-middleware';
import { readJsonBody } from '@/lib/request-validation';
import { logServerEvent } from '@/lib/server-logger';

const acceptSchema = z.object({
  token: z.string().min(1).max(128),
  password: z.string().min(MIN_INVITE_PASSWORD_LENGTH).max(MAX_INVITE_PASSWORD_LENGTH),
}).strict();

/**
 * Public (no session yet): redeems a Portal Invite. The account is created with the invite's email, linked to the
 * client and the invite marked used, atomically. The page then signs in with the same password and opens /portal.
 */
export const POST = rateLimited(authLimiter)(async (request: NextRequest) => {
  const parsed = await readJsonBody(request, acceptSchema);
  if (parsed.kind === 'malformed_json') return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  if (parsed.kind === 'invalid_payload') {
    return NextResponse.json({ error: `Choose a password of ${MIN_INVITE_PASSWORD_LENGTH} to ${MAX_INVITE_PASSWORD_LENGTH} characters.`, code: 'INVALID_REQUEST' }, { status: 400 });
  }
  try {
    const result = await acceptPortalInvite({ token: parsed.data.token, password: parsed.data.password, now: new Date() });
    if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
    return NextResponse.json({ success: true, email: result.email, redirect_to: '/portal' }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.portal.invite.accept.error', error });
    return NextResponse.json({ error: 'Could not accept the invite. Try again.' }, { status: 500 });
  }
});
