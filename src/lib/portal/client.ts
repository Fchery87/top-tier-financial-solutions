import { asc, eq, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import { clients } from '@/db/schema';

/**
 * The portal user's client id, or null when the user has no client record. Always `eq(clients.userId, userId)`:
 * the id comes from the portal session, never from a request. With several client rows a non-archived one wins, and
 * among those the oldest (the same rule migration 0059 used), so every portal route and screen resolves the same
 * client and an archived duplicate never shadows the live file. Every /api/portal/* route and portal loader uses it.
 */
export async function findPortalClientId(userId: string): Promise<string | null> {
  const [client] = await db
    .select({ id: clients.id })
    .from(clients)
    .where(eq(clients.userId, userId))
    .orderBy(sql`(${clients.archivedAt} is not null)`, asc(clients.createdAt), asc(clients.id))
    .limit(1);
  return client?.id ?? null;
}
