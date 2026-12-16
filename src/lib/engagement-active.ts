import { eq } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import { db } from '@/db/client';
import { serviceEngagements } from '@/db/schema';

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
