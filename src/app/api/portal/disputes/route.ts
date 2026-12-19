import { NextResponse } from 'next/server';

import { findPortalClientId } from '@/lib/portal/client';


import { loadPortalDisputes } from '@/lib/portal/overview';
import { logServerEvent } from '@/lib/server-logger';
import { getPortalSessionUser } from '@/lib/portal-session';

async function getAuthenticatedUser() {
  return getPortalSessionUser();
}

export async function GET() {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    // First, find the client record for this user
    const clientId = await findPortalClientId(user.id);

    if (!clientId) {
      return NextResponse.json({ 
        disputes: [],
        stats: {
          total: 0,
          in_progress: 0,
          deleted: 0,
          awaiting: 0,
        }
      });
    }

    return NextResponse.json(await loadPortalDisputes(clientId));
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.portal.disputes.error', error: error });
    return NextResponse.json({ error: 'Failed to fetch disputes' }, { status: 500 });
  }
}
