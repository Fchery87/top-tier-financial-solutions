import { headers } from 'next/headers';
import { auth } from '@/lib/auth';
import { isUserBanned } from '@/lib/user-ban';
import { isPortalAccountClosed } from '@/lib/portal-account';

export type PortalSessionUser = NonNullable<Awaited<ReturnType<typeof auth.api.getSession>>>['user'];

/**
 * The signed-in user for a `/api/portal/*` request, or null when there is no session, the user is actively
 * banned, or the client's account is closed (archived). The ban and the archive are read from the database on
 * every call: Better Auth's cookie cache can keep a session alive for up to five minutes after a ban. Every
 * portal route goes through here, so a closed account gets the routes' 401 everywhere. Callers still scope every
 * query to `eq(clients.userId, user.id)`.
 */
export async function getPortalSessionUser(): Promise<PortalSessionUser | null> {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session?.user?.id) return null;
  if (await isUserBanned(session.user.id)) return null;
  if (await isPortalAccountClosed(session.user.id)) return null;
  return session.user;
}
