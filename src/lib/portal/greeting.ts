import { eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { clients } from '@/db/schema';
import { readableIdentity } from '@/lib/db-encryption';
import { logServerEvent } from '@/lib/server-logger';
import { findPortalClientId } from './client';

/** The first name on the client's own record, for the portal greeting; null when there is none to show. */
export async function loadPortalGreetingName(userId: string): Promise<string | null> {
  try {
    const clientId = await findPortalClientId(userId);
    if (!clientId) return null;
    const [client] = await db.select({ firstName: clients.firstName }).from(clients).where(eq(clients.id, clientId)).limit(1);
    return (client?.firstName && readableIdentity(client.firstName)?.trim()) || null;
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.lib.portal.greeting.failed', error });
    return null;
  }
}
