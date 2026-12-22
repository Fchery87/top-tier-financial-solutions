import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { recordAdminActivity } from '@/lib/admin-activity';
import { db } from '@/db/client';
import {
  runDisputeEscalationAutomation,
  writeDisputeEscalationFailure,
} from '@/lib/dispute-escalation-runner';
import { logServerEvent } from '@/lib/server-logger';
import { readJsonBody, validationErrorResponse } from '@/lib/request-validation';

const runSchema = z.strictObject({ dryRun: z.boolean() });

export async function POST(request: NextRequest) {
  const adminUser = await requireCapability('settings:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  }

  // A live run drafts letters, so it needs an explicit dryRun: false; anything unreadable starts nothing.
  const body = await readJsonBody(request, runSchema);
  if (body.kind !== 'valid') return validationErrorResponse(body);
  const { dryRun } = body.data;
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
