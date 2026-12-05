import { NextRequest, NextResponse } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { manualItemSchema } from '@/lib/report-view/correction-rules';
import { addManualItem } from '@/lib/report-view/corrections-store';
import { logServerEvent } from '@/lib/server-logger';

/** Adds a negative item staff can see on the report but the parser missed. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const adminUser = await requireCapability('disputes:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }
  const { id: clientId } = await params;

  const body = await request.json().catch(() => null);
  const parsed = manualItemSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, { status: 400 });
  }

  try {
    const result = await addManualItem({ ...parsed.data, clientId, actorUserId: adminUser.id, now: new Date() });
    if (result.result === 'rejected') {
      return NextResponse.json({ error: result.error, code: result.code }, { status: result.status });
    }
    return NextResponse.json({ id: result.id }, { status: 201 });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.clients.negative_items.post.error', error });
    return NextResponse.json({ error: 'Failed to add item' }, { status: 500 });
  }
}
