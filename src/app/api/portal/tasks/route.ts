import { NextResponse } from 'next/server';

import { findPortalClientId } from '@/lib/portal/client';


import { loadPortalTasks } from '@/lib/portal/overview';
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
    const clientId = await findPortalClientId(user.id);

    if (!clientId) {
      return NextResponse.json({ tasks: [] });
    }

    return NextResponse.json({ tasks: await loadPortalTasks(clientId) });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.portal.tasks.error', error: error });
    return NextResponse.json({ error: 'Failed to fetch tasks' }, { status: 500 });
  }
}
