import { eq } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import { db } from '@/db/client';
import { serviceEngagements } from '@/db/schema';

export const ENGAGEMENT_NOT_ACTIVE_CODE = 'ENGAGEMENT_NOT_ACTIVE';

/**
 * External execution (dispute submission, Services Rendered) is only allowed for an `active` engagement: a closed
 * or superseded one (for example cancelled inside the CROA Cancellation Window) never executes work or bills.
 * Returns the 409 response to send, or null when the engagement is active (or has no id to check).
 */
export async function engagementNotActiveResponse(engagementId: string | null | undefined): Promise<NextResponse | null> {
  if (!engagementId) return null;
  const [engagement] = await db
    .select({ status: serviceEngagements.status })
    .from(serviceEngagements)
    .where(eq(serviceEngagements.id, engagementId))
    .limit(1);
  if (engagement && engagement.status === 'active') return null;
  return NextResponse.json(
    { error: 'The service engagement is not active', code: ENGAGEMENT_NOT_ACTIVE_CODE },
    { status: 409 },
  );
}
