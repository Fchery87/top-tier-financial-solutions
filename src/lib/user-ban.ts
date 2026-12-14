import { eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { user } from '@/db/schema';
import { isBanActive } from '@/lib/ban-policy';
import { logServerEvent } from '@/lib/server-logger';

/**
 * Reads the user's ban straight from the database (one primary-key lookup). Better Auth's session cookie cache
 * can serve a session for up to five minutes, so it is never trusted for a ban. Fails closed: a missing user or a
 * failed read counts as banned.
 */
export async function isUserBanned(userId: string, now: Date = new Date()): Promise<boolean> {
  try {
    const [row] = await db
      .select({ banned: user.banned, banExpires: user.banExpires })
      .from(user)
      .where(eq(user.id, userId))
      .limit(1);
    if (!row) return true;
    return isBanActive(row, now);
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.lib.user_ban.read_failed', error });
    return true;
  }
}
