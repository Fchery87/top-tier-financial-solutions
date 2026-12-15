import { NextResponse } from 'next/server';
import { db } from '@/db/client';
import { clients } from '@/db/schema';
import { eq } from 'drizzle-orm';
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
    const [client] = await db
      .select()
      .from(clients)
      .where(eq(clients.userId, user.id))
      .limit(1);

    if (!client) {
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

    return NextResponse.json(await loadPortalDisputes(client.id));
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.portal.disputes.error', error: error });
    return NextResponse.json({ error: 'Failed to fetch disputes' }, { status: 500 });
  }
}
