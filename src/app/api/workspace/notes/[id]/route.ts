import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db/client';
import { clientNotes } from '@/db/schema';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { eq } from 'drizzle-orm';
import { logServerEvent } from '@/lib/server-logger';
import { recordAdminActivity } from '@/lib/admin-activity';

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const adminUser = await requireCapability('clients:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  const { id } = await params;

  try {
    await db.transaction(async (tx) => {
      const deleted = await tx.delete(clientNotes).where(eq(clientNotes.id, id)).returning({ id: clientNotes.id, clientId: clientNotes.clientId });
      if (deleted.length === 0) return;
      await recordAdminActivity(tx, {
        actorUserId: adminUser.id,
        action: 'client_note.deleted',
        subjectType: 'client_note',
        subjectId: id,
        metadata: { clientId: deleted[0].clientId },
      });
    });
    return NextResponse.json({ success: true });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.notes.id.error', error: error });
    return NextResponse.json({ error: 'Failed to delete note' }, { status: 500 });
  }
}
