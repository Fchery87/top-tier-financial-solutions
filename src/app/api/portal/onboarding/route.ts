import { NextRequest, NextResponse } from 'next/server';

import { findPortalClientId } from '@/lib/portal/client';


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
    const clientId = await findPortalClientId(user.id);

    if (!clientId) {
      return NextResponse.json({ engagement_id: null, blockers: [], is_ready_for_first_work: false });
    }

    return NextResponse.json(await loadPortalOnboarding(clientId));
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.portal.onboarding.error', error: error });
    return NextResponse.json({ error: 'Failed to fetch onboarding blockers' }, { status: 500 });
  }
}
