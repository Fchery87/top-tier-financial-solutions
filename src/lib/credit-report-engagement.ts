import { and, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { serviceEngagements } from '@/db/schema';

/**
 * The client's one active Credit Restoration engagement, or null when there are none or several.
 * Only this engagement may be stamped on a report: a credit_audit engagement would make deletion
 * detection skip the report as not pay-per-delete, so it is never chosen here.
 */
export async function resolveActiveRestorationEngagement(clientId: string): Promise<{ engagementId: string | null; activeCount: number }> {
  const active = await db
    .select({ id: serviceEngagements.id })
    .from(serviceEngagements)
    .where(and(
      eq(serviceEngagements.clientId, clientId),
      eq(serviceEngagements.serviceType, 'credit_restoration'),
      eq(serviceEngagements.status, 'active'),
    ));
  return { engagementId: active.length === 1 ? active[0].id : null, activeCount: active.length };
}
