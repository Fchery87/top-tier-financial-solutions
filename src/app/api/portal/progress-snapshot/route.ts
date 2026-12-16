import { NextRequest, NextResponse } from 'next/server';

import { findPortalClientId } from '@/lib/portal/client';


import { loadPortalProgressSnapshot } from '@/lib/portal/overview';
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
    const clientId = await findPortalClientId(user.id);

    if (!clientId) {
      return NextResponse.json({ snapshot: null });
    }

    return NextResponse.json({ snapshot: await loadPortalProgressSnapshot(clientId) });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.portal.progress.snapshot.error', error: error });
    return NextResponse.json({ error: 'Failed to fetch progress snapshot' }, { status: 500 });
  }
}
