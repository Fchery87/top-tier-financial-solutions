import { eq } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import { db } from '@/db/client';
import { serviceEngagements } from '@/db/schema';
import { activeEngagementIds } from '@/lib/client-agreements/legacy-agreement';

export const ENGAGEMENT_NOT_ACTIVE_CODE = 'ENGAGEMENT_NOT_ACTIVE';

export const ENGAGEMENT_REQUIRED_CODE = 'ENGAGEMENT_REQUIRED';

/**
 * External execution (dispute submission, Services Rendered) is only allowed for an `active` engagement that belongs to
 * the same client: a closed or superseded one (for example cancelled inside the CROA Cancellation Window) never executes
 * work or bills, and another client's engagement is never accepted. With `requireEngagement`, a missing engagement id is
 * refused too (a dispute cannot be recorded as submitted without an engagement that gates it).
 * Returns the 409 response to send, or null when the engagement is active and the client's own.
 */
export async function engagementNotActiveResponse(
  engagementId: string | null | undefined,
  options: { clientId: string; requireEngagement?: boolean },
): Promise<NextResponse | null> {
  if (!engagementId) {
    if (!options.requireEngagement) return null;
    return NextResponse.json(
      { error: 'A service engagement is required to record a submission', code: ENGAGEMENT_REQUIRED_CODE },
      { status: 409 },
    );
  }
  const [engagement] = await db
    .select({ status: serviceEngagements.status, clientId: serviceEngagements.clientId })
    .from(serviceEngagements)
    .where(eq(serviceEngagements.id, engagementId))
    .limit(1);
  if (engagement && engagement.status === 'active' && engagement.clientId === options.clientId) return null;
  return NextResponse.json(
    { error: 'The service engagement is not active', code: ENGAGEMENT_NOT_ACTIVE_CODE },
    { status: 409 },
  );
}

/**
 * Resolves the engagement that gates recording a dispute as submitted. A dispute that already names one is checked as
 * before (the client's own, active). A dispute created without one (generated drafts, quick re-disputes, escalations)
 * falls back to the client's SOLE active engagement: with exactly one it is used (the caller persists it on the
 * dispute), with none the submission is refused as ENGAGEMENT_NOT_ACTIVE, and with several none is guessed
 * (ENGAGEMENT_REQUIRED). One helper serves both the PUT and POST dispute routes.
 */
export async function resolveSubmissionEngagement(
  engagementId: string | null | undefined,
  clientId: string,
): Promise<{ engagementId: string; response: null } | { engagementId: null; response: NextResponse }> {
  if (engagementId) {
    const inactive = await engagementNotActiveResponse(engagementId, { clientId, requireEngagement: true });
    return inactive ? { engagementId: null, response: inactive } : { engagementId, response: null };
  }
  const active = await activeEngagementIds(db, clientId);
  if (active.length === 1) {
    // Same client-ownership and active checks as an explicit engagement.
    const inactive = await engagementNotActiveResponse(active[0], { clientId, requireEngagement: true });
    return inactive ? { engagementId: null, response: inactive } : { engagementId: active[0], response: null };
  }
  if (active.length === 0) {
    return {
      engagementId: null,
      response: NextResponse.json(
        { error: 'The service engagement is not active', code: ENGAGEMENT_NOT_ACTIVE_CODE },
        { status: 409 },
      ),
    };
  }
  return {
    engagementId: null,
    response: NextResponse.json(
      { error: 'A service engagement is required to record a submission', code: ENGAGEMENT_REQUIRED_CODE },
      { status: 409 },
    ),
  };
}
