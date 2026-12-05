import { NextRequest, NextResponse } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { dispositionSchema } from '@/lib/report-view/correction-rules';
import { setDisposition } from '@/lib/report-view/corrections-store';
import { logServerEvent } from '@/lib/server-logger';

/** Marks a negative item as disputable, or as not being disputed (with a reason). */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string; itemId: string }> }) {
  const adminUser = await requireCapability('disputes:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }
  const { id: clientId, itemId } = await params;

  const body = await request.json().catch(() => null);
  const parsed = dispositionSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, { status: 400 });
  }

  try {
    const result = await setDisposition({
      clientId,
      negativeItemId: itemId,
      disposition: parsed.data.disposition,
      reason: parsed.data.reason ?? null,
      actorUserId: adminUser.id,
      now: new Date(),
    });
    if (result.result === 'rejected') {
      return NextResponse.json({ error: result.error, code: result.code }, { status: result.status });
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.clients.negative_items.disposition.error', error });
    return NextResponse.json({ error: 'Failed to update item' }, { status: 500 });
  }
}
