import { NextRequest, NextResponse } from 'next/server';
import { asc, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { clients } from '@/db/schema';
import { loadPortalOnboarding } from '@/lib/portal/overview';
import { logServerEvent } from '@/lib/server-logger';
import { getPortalSessionUser } from '@/lib/portal-session';

async function getAuthenticatedUser() {
  return getPortalSessionUser();
}

export async function GET(_request: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const [client] = await db
      .select({ id: clients.id })
      .from(clients)
      .where(eq(clients.userId, user.id))
      // Oldest client first, the same rule migration 0059 used to place legacy documents.
      .orderBy(asc(clients.createdAt), asc(clients.id))
      .limit(1);

    if (!client) {
      return NextResponse.json({ engagement_id: null, blockers: [], is_ready_for_first_work: false });
    }

    return NextResponse.json(await loadPortalOnboarding(client.id));
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.portal.onboarding.error', error: error });
    return NextResponse.json({ error: 'Failed to fetch onboarding blockers' }, { status: 500 });
  }
}
