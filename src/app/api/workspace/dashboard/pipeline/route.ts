import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { logServerEvent } from '@/lib/server-logger';
import { readJsonBody, validationErrorResponse } from '@/lib/request-validation';
import { loadPipeline, moveClientToStageGroup } from '@/lib/client-workspace/pipeline-store';
import { STAGE_CHANGED_MESSAGE, STAGE_GROUPS } from '@/lib/client-workspace/stages';
import { CLIENT_ARCHIVED_CODE, CLIENT_ARCHIVED_MESSAGE } from '@/lib/client-workspace/client-active';

export async function GET(_request: NextRequest) {
  const adminUser = await requireCapability('clients:read');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  try {
    return NextResponse.json(await loadPipeline(new Date()));
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.dashboard.pipeline.error', error: error });
    return NextResponse.json({ error: 'Failed to fetch pipeline data' }, { status: 500 });
  }
}

const moveSchema = z.object({
  clientId: z.string().trim().min(1).max(128),
  newStage: z.enum(STAGE_GROUPS as [string, ...string[]]),
}).strict();

const GATE_BLOCKED_ERROR = 'Compliance Gate must pass before Ready for First Work';

// Move a client's engagement to another stage group (drag-drop). Writes service_engagements.lifecycle_stage only.
export async function PATCH(request: NextRequest) {
  const adminUser = await requireCapability('agreements:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  try {
    const parsed = await readJsonBody(request, moveSchema);
    if (parsed.kind !== 'valid') return validationErrorResponse(parsed);

    const outcome = await moveClientToStageGroup({
      clientId: parsed.data.clientId,
      group: parsed.data.newStage as (typeof STAGE_GROUPS)[number],
      now: new Date(),
    });
    switch (outcome.result) {
      case 'moved':
      case 'unchanged':
        return NextResponse.json({ success: true });
      case 'not_found':
        return NextResponse.json({ error: 'Client not found' }, { status: 404 });
      case 'no_active_engagement':
        return NextResponse.json({ error: 'Open an engagement for this client before moving it' }, { status: 409 });
      case 'gate_blocked':
        return NextResponse.json({ error: GATE_BLOCKED_ERROR, blocking_checks: outcome.blockingChecks }, { status: 409 });
      case 'client_archived':
        return NextResponse.json({ error: CLIENT_ARCHIVED_MESSAGE, code: CLIENT_ARCHIVED_CODE }, { status: 409 });
      case 'stage_changed':
        return NextResponse.json({ error: STAGE_CHANGED_MESSAGE, code: 'STAGE_CHANGED' }, { status: 409 });
      case 'new_engagement':
        return NextResponse.json({ error: GATE_BLOCKED_ERROR, blocking_checks: [] }, { status: 409 });
    }
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.dashboard.pipeline.error', error: error });
    return NextResponse.json({ error: 'Failed to update client stage' }, { status: 500 });
  }
}
