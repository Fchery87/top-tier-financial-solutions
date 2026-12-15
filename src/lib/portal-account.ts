import { eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { clients } from '@/db/schema';
import { logServerEvent } from '@/lib/server-logger';

/**
 * True when the portal user's client file is archived (the account is closed). Restoring the client clears
 * `archived_at`, which reopens the portal with no other state to undo. A user with no client row is not closed
 * (routes keep their own empty states). With several client rows it is closed only when all are archived. Fails closed: a failed read counts as closed.
 */
export async function isPortalAccountClosed(userId: string): Promise<boolean> {
  try {
    const rows = await db
      .select({ archivedAt: clients.archivedAt })
      .from(clients)
      .where(eq(clients.userId, userId));
    // Portal routes pick one client row per user with an unordered limit(1), so with several rows the account is
    // closed only when every linked client is archived: restoring any one of them reopens it, deterministically.
    return rows.length > 0 && rows.every((row) => Boolean(row.archivedAt));
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.lib.portal_account.closed_read_failed', error });
    return true;
  }
}
