import { NextResponse, type NextRequest } from 'next/server';
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/db/client';
import { clients } from '@/db/schema';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { assertSubmissionAllowed, disputeRefusalResponse } from '@/lib/disputes/create-and-submit';
import { letterIdentityIncompleteBody, tryLoadLetterConsumerIdentity } from '@/lib/letter-consumer-identity';
import { ENGAGEMENT_REQUIRED_CODE } from '@/lib/engagement-active';
import { renderPackets } from '@/lib/mail-dispatch/pdf';
import { getRateLimitKey, sensitiveLimiter } from '@/lib/rate-limit';
import { buildSecondaryBureauLetter, SECONDARY_LETTER_KINDS } from '@/lib/secondary-bureau-letters';
import { getSecondaryBureau } from '@/lib/secondary-bureaus';
import { recordSensitiveRead } from '@/lib/sensitive-read-audit';
import { logServerEvent } from '@/lib/server-logger';
import { SECONDARY_BUREAU_IDS } from '@/lib/typed-dispute-items';

const ROUTE = '/api/workspace/clients/[id]/secondary-bureau-freezes/letter';
const querySchema = z.object({ bureau: z.enum(SECONDARY_BUREAU_IDS), type: z.enum(SECONDARY_LETTER_KINDS) });

/**
 * A freeze or opt-out letter as a PDF. It carries the client's identity and is ready to mail, so it needs what a final
 * dispute packet needs: the same capabilities, a sensitive-read audit, a cleared Compliance Gate and an ended
 * Cancellation Window. Downloading changes no status.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const actor = await requireCapability('disputes:read');
  if (!actor || !await requireCapability('clients:read') || !await requireCapability('disputes:write')) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  }
  if (request.headers.get('sec-fetch-site') === 'cross-site') {
    return NextResponse.json({ error: 'Open the letter from the workspace' }, { status: 403 });
  }
  const query = querySchema.safeParse(Object.fromEntries(request.nextUrl.searchParams));
  if (!query.success) return NextResponse.json({ error: 'Unknown agency or letter type' }, { status: 400 });
  const { bureau: bureauId, type } = query.data;
  const { id: clientId } = await params;

  try {
    const rate = await sensitiveLimiter.limit(getRateLimitKey(request, actor.id));
    if (!rate.success) return NextResponse.json({ error: 'Too many downloads. Try again shortly.' }, { status: 429 });
    const [client] = await db.select({ id: clients.id }).from(clients)
      .where(and(eq(clients.id, clientId), isNull(clients.archivedAt))).limit(1);
    const bureau = getSecondaryBureau(bureauId);
    if (!client || !bureau) return NextResponse.json({ error: 'Client not found' }, { status: 404 });
    if (type === 'opt_out' && !bureau.optOutLetter) {
      return NextResponse.json({ error: 'Opt-out wording not confirmed for this agency' }, { status: 409 });
    }
    await assertSubmissionAllowed({ clientId, serviceEngagementId: null });
    await recordSensitiveRead(db, { actorUserId: actor.id, requestId: crypto.randomUUID(), route: ROUTE, kind: 'client_record', clientId });
    const loaded = await tryLoadLetterConsumerIdentity(clientId);
    if (!loaded.ok) return NextResponse.json(letterIdentityIncompleteBody(loaded.error), { status: 409 });

    const packet = buildSecondaryBureauLetter({ kind: type, bureau, identity: loaded.identity, date: new Date() });
    const rendered = await renderPackets([{ id: bureauId, files: [], ...packet }], false);
    if ('issues' in rendered) return NextResponse.json({ error: 'This address cannot be printed. Check the client address.' }, { status: 409 });
    return new NextResponse(Uint8Array.from(rendered.bytes), { headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${bureauId}-${type.replace('_', '-')}-letter.pdf"`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    } });
  } catch (error) {
    const refusal = disputeRefusalResponse(error);
    if (refusal) {
      const { code } = (await refusal.clone().json()) as { code?: string };
      // The letter belongs to no dispute, so nothing says which engagement it is for and none is guessed.
      return code === ENGAGEMENT_REQUIRED_CODE
        ? NextResponse.json({ error: 'This client has more than one active credit restoration engagement, so the letter cannot be tied to one. Leave only one active, then download it again.', code }, { status: 409 })
        : refusal;
    }
    logServerEvent({ level: 'error', event: 'workspace.secondary_bureau_letter.download_failed', actorUserId: actor.id, resourceId: clientId, error });
    return NextResponse.json({ error: 'Could not prepare the letter' }, { status: 500 });
  }
}
