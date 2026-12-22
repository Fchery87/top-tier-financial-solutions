import { NextRequest, NextResponse } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { recordAdminActivity } from '@/lib/admin-activity';
import { db } from '@/db/client';
import {
  runDisputeEscalationAutomation,
  writeDisputeEscalationFailure,
} from '@/lib/dispute-escalation-runner';
import { logServerEvent } from '@/lib/server-logger';

export async function POST(request: NextRequest) {
  const adminUser = await requireCapability('settings:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  }

  const body = await request.json().catch(() => ({})) as { dryRun?: boolean } | null;
  const dryRun = !!body?.dryRun;
  try {

    const result = await runDisputeEscalationAutomation({ dryRun });
    await db.transaction(async (tx) => {
      await recordAdminActivity(tx, {
        actorUserId: adminUser.id,
        action: 'automation.dispute_escalations.run',
        subjectType: 'automation',
        metadata: { dryRun },
      });
    });
    return NextResponse.json(result);
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.automation.dispute.escalations.run.error', error: error });
    try {
      await writeDisputeEscalationFailure(dryRun);
    } catch (settingsError) {
      logServerEvent({ level: 'error', event: 'server.app.api.admin.automation.dispute.escalations.run.error', error: settingsError });
    }
    return NextResponse.json({ error: 'Failed to run dispute escalation automation' }, { status: 500 });
  }
}
