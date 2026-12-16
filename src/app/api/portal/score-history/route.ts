import { NextResponse } from 'next/server';

import { findPortalClientId } from '@/lib/portal/client';


import { loadPortalScoreHistory } from '@/lib/portal/overview';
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
    // Find the client record for this user
    const clientId = await findPortalClientId(user.id);

    if (!clientId) {
      return NextResponse.json({ 
        history: [],
        summary: null,
      });
    }

    // Clients only see scores recorded up to their latest released audit report.
    return NextResponse.json(await loadPortalScoreHistory(clientId));
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.portal.score.history.error', error: error });
    return NextResponse.json({ error: 'Failed to fetch score history' }, { status: 500 });
  }
}
