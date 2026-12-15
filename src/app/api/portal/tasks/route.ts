import { NextResponse } from 'next/server';
import { db } from '@/db/client';
import { clients } from '@/db/schema';
import { eq } from 'drizzle-orm';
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
    const [client] = await db
      .select()
      .from(clients)
      .where(eq(clients.userId, user.id))
      .limit(1);

    if (!client) {
      return NextResponse.json({ tasks: [] });
    }

    return NextResponse.json({ tasks: await loadPortalTasks(client.id) });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.portal.tasks.error', error: error });
    return NextResponse.json({ error: 'Failed to fetch tasks' }, { status: 500 });
  }
}
