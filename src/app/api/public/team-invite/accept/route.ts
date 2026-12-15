import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { MAX_INVITE_PASSWORD_LENGTH, MIN_INVITE_PASSWORD_LENGTH } from '@/lib/invites/credential-account';
import { acceptTeamInvite } from '@/lib/invites/team-invite-store';
import { authLimiter } from '@/lib/rate-limit';
import { rateLimited } from '@/lib/rate-limit-middleware';
import { boundedText, readJsonBody } from '@/lib/request-validation';
import { logServerEvent } from '@/lib/server-logger';

// The role comes only from the invite row; a body cannot carry one (strict).
const acceptSchema = z.object({
  token: z.string().min(1).max(128),
  name: boundedText({ field: 'Name', maximumLength: 120 }),
  password: z.string().min(MIN_INVITE_PASSWORD_LENGTH).max(MAX_INVITE_PASSWORD_LENGTH),
}).strict();

/** Public (no session yet): redeems a Team Invite. The page then signs in with the same password. */
export const POST = rateLimited(authLimiter)(async (request: NextRequest) => {
  const parsed = await readJsonBody(request, acceptSchema);
  if (parsed.kind === 'malformed_json') return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  if (parsed.kind === 'invalid_payload') {
    return NextResponse.json({ error: `Enter your name and a password of ${MIN_INVITE_PASSWORD_LENGTH} to ${MAX_INVITE_PASSWORD_LENGTH} characters.`, code: 'INVALID_REQUEST' }, { status: 400 });
  }
  try {
    const result = await acceptTeamInvite({ ...parsed.data, now: new Date() });
    if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
    return NextResponse.json({ success: true, email: result.email, redirect_to: '/workspace' }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.public.team_invite.accept.error', error });
    return NextResponse.json({ error: 'Could not accept the invite. Try again.' }, { status: 500 });
  }
});
