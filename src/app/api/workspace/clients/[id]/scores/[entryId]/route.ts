import { NextRequest, NextResponse } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { creditScoreHistory } from '@/db/schema';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { recordAdminActivity } from '@/lib/admin-activity';
import { logServerEvent } from '@/lib/server-logger';

type RouteContext = { params: Promise<{ id: string; entryId: string }> };

export async function DELETE(_request: NextRequest, context: RouteContext) {
  const adminUser = await requireCapability('clients:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }
  const { id, entryId } = await context.params;

  try {
    // The entry must belong to the client in the URL.
    const [entry] = await db
      .select({ id: creditScoreHistory.id, source: creditScoreHistory.source })
      .from(creditScoreHistory)
      .where(and(eq(creditScoreHistory.id, entryId), eq(creditScoreHistory.clientId, id)))
      .limit(1);
    if (!entry) return NextResponse.json({ error: 'Score entry not found' }, { status: 404 });
    if (entry.source !== 'manual_entry') {
      return NextResponse.json({ error: 'Only manual entries can be deleted', code: 'NOT_MANUAL' }, { status: 409 });
    }

    // The source check is repeated in the delete itself so imported history can never be removed here.
    await db
      .delete(creditScoreHistory)
      .where(and(eq(creditScoreHistory.id, entryId), eq(creditScoreHistory.clientId, id), eq(creditScoreHistory.source, 'manual_entry')));
    try {
      await recordAdminActivity(db, {
        actorUserId: adminUser.id,
        action: 'manual_score.deleted',
        subjectType: 'client_record',
        subjectId: id,
        metadata: { entryId },
      });
    } catch (error) {
      logServerEvent({ level: 'error', event: 'server.app.api.workspace.clients.scores.activity.error', error });
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.clients.scores.delete.error', error });
    return NextResponse.json({ error: 'Failed to delete score entry' }, { status: 500 });
  }
}
