import { clientArchivedResponse } from '@/lib/client-workspace/client-active';
import { NextRequest, NextResponse } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { DISPUTE_CYCLE_ONE_DRAFT_INDEX, disputeCycles, serviceEngagements } from '@/db/schema';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { evaluateDisputeCycleDraft } from '@/lib/dispute-cycle-workflow';
import { createSelectedDraft, loadDraftCycle } from '@/lib/next-round-store';
import { logServerEvent } from '@/lib/server-logger';
import { uniqueViolationConstraint } from '@/lib/unique-violation';

const DRAFT_EXISTS = { code: 'DISPUTE_CYCLE_DRAFT_EXISTS', error: 'This engagement already has a draft dispute cycle' } as const;

function parseJsonArray(value: string | null) {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function formatCycle(cycle: typeof disputeCycles.$inferSelect) {
  return {
    id: cycle.id,
    client_id: cycle.clientId,
    service_engagement_id: cycle.serviceEngagementId,
    cycle_number: cycle.cycleNumber,
    status: cycle.status,
    item_selection: parseJsonArray(cycle.itemSelection),
    created_at: cycle.createdAt?.toISOString(),
    updated_at: cycle.updatedAt?.toISOString(),
  };
}

export async function POST(request: NextRequest) {
  const adminUser = await requireCapability('disputes:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  }

  let draftEngagementId: string | null = null;
  try {
    const body = await request.json();
    const clientId = body.client_id;
    const serviceEngagementId = body.service_engagement_id;
    const cycleNumber = body.cycle_number;
    const itemSelection = Array.isArray(body.item_selection) ? body.item_selection : [];

    if (!clientId || !serviceEngagementId || !cycleNumber) {
      return NextResponse.json({ error: 'Client ID, service engagement ID, and cycle number are required' }, { status: 400 });
    }

    const archived = await clientArchivedResponse(clientId);
    if (archived) return archived;

    const cycleDecision = evaluateDisputeCycleDraft({ itemSelection });
    if (!cycleDecision.allowed) {
      return NextResponse.json({
        error: cycleDecision.reason,
        code: cycleDecision.code,
      }, { status: 400 });
    }

    const [engagement] = await db
      .select({ id: serviceEngagements.id, clientId: serviceEngagements.clientId })
      .from(serviceEngagements)
      .where(and(eq(serviceEngagements.id, serviceEngagementId), eq(serviceEngagements.clientId, clientId)))
      .limit(1);

    if (!engagement) {
      return NextResponse.json({ error: 'Service engagement not found for client' }, { status: 404 });
    }
    draftEngagementId = engagement.id;

    // One draft per engagement (partial unique index); the next-round list uses that draft.
    const existing = await loadDraftCycle(serviceEngagementId);
    if (existing) {
      return NextResponse.json({ ...DRAFT_EXISTS, id: existing.id }, { status: 409 });
    }

    const created = await createSelectedDraft({ clientId, serviceEngagementId, cycleNumber, itemSelection });
    if (!created) {
      return NextResponse.json({ error: 'A selected item does not belong to this client', code: 'INVALID_VALUE' }, { status: 400 });
    }

    return NextResponse.json(formatCycle(created), { status: 201 });
  } catch (error) {
    if (draftEngagementId && uniqueViolationConstraint(error) === DISPUTE_CYCLE_ONE_DRAFT_INDEX) {
      const raced = await loadDraftCycle(draftEngagementId).catch(() => null);
      return NextResponse.json({ ...DRAFT_EXISTS, id: raced?.id ?? null }, { status: 409 });
    }
    // Drizzle errors echo INSERT parameters; never log the error itself.
    logServerEvent({ level: 'error', event: 'server.app.api.admin.dispute.cycles.error' });
    return NextResponse.json({ error: 'Failed to create dispute cycle' }, { status: 500 });
  }
}
