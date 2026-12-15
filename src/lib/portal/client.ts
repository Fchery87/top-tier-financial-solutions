import { asc, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { clients } from '@/db/schema';

/**
 * The portal user's client id, or null when the user has no client record. Always `eq(clients.userId, userId)`:
 * the id comes from the portal session, never from a request. With several client rows the oldest is used, the
 * same rule migration 0059 and the document routes use, so every portal screen shows the same client.
 */
export async function findPortalClientId(userId: string): Promise<string | null> {
  const [client] = await db
    .select({ id: clients.id })
    .from(clients)
    .where(eq(clients.userId, userId))
    .orderBy(asc(clients.createdAt), asc(clients.id))
    .limit(1);
  return client?.id ?? null;
}
