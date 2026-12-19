import { redirect } from 'next/navigation';
import { getPortalSessionUser } from '@/lib/portal-session';
import { loadPortalOverview, type PortalOverview as Overview } from '@/lib/portal/overview';
import { logServerEvent } from '@/lib/server-logger';
import PortalOverview from '@/components/portal/PortalOverview';
import { PortalLoadError } from '@/components/portal/PortalLoadError';

export const dynamic = 'force-dynamic';

/**
 * Portal Overview. Loaded on the server from the client's own records and `service_engagements` (no legacy
 * `client_cases`), scoped through the portal session to `eq(clients.userId, session.user.id)`.
 */
export default async function PortalPage() {
  const user = await getPortalSessionUser();
  // The layout already redirects or shows the closed-account notice; this covers a session that ended in between.
  if (!user) redirect('/sign-in?next=/portal');

  let overview: Overview;
  try {
    overview = await loadPortalOverview(user.id, new Date());
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.portal.overview.load_failed', error });
    return <PortalLoadError />;
  }
  return <PortalOverview overview={overview} />;
}
