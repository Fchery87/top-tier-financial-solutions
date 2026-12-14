import { randomUUID } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/db/client';
import { clients, engagementLifecycleStageEnum, serviceEngagements } from '@/db/schema';
import { setEngagementStage, STAGE_CHANGED_MESSAGE } from '@/lib/client-workspace/stages';
import { clientArchivedResponse } from '@/lib/client-workspace/client-active';
import { checkStageGate } from '@/lib/client-workspace/stage-gate';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { logServerEvent } from '@/lib/server-logger';
import { readJsonBody, validationErrorResponse } from '@/lib/request-validation';

const lifecycleStageSchema = z.enum(engagementLifecycleStageEnum.enumValues);

const createSchema = z.object({
  client_id: z.string().trim().min(1).max(128),
  service_type: z.enum(['credit_audit', 'credit_restoration']),
  lifecycle_stage: lifecycleStageSchema.optional(),
}).strict();

const stageChangeSchema = z.object({
  id: z.string().trim().min(1).max(128),
  lifecycle_stage: lifecycleStageSchema,
}).strict();

const GATE_BLOCKED_ERROR = 'Compliance Gate must pass before Ready for First Work';

function formatEngagement(engagement: typeof serviceEngagements.$inferSelect) {
  return {
    id: engagement.id,
    client_id: engagement.clientId,
    service_type: engagement.serviceType,
    status: engagement.status,
    lifecycle_stage: engagement.lifecycleStage,
    opened_at: engagement.openedAt?.toISOString(),
    closed_at: engagement.closedAt?.toISOString() || null,
    closure_reason: engagement.closureReason,
    created_at: engagement.createdAt?.toISOString(),
    updated_at: engagement.updatedAt?.toISOString(),
  };
}

export async function GET(request: NextRequest) {
  const adminUser = await requireCapability('agreements:read');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  }

  const clientId = request.nextUrl.searchParams.get('client_id');
  if (!clientId) {
    return NextResponse.json({ error: 'Client ID is required' }, { status: 400 });
  }

  try {
    const items = await db
      .select()
      .from(serviceEngagements)
      .where(eq(serviceEngagements.clientId, clientId));

    return NextResponse.json({ items: items.map(formatEngagement) });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.service.engagements.error', error: error });
    return NextResponse.json({ error: 'Failed to fetch service engagements' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  const adminUser = await requireCapability('agreements:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  }

  try {
    const parsed = await readJsonBody(request, createSchema);
    if (parsed.kind !== 'valid') return validationErrorResponse(parsed);
    const { client_id: clientId, service_type: serviceType } = parsed.data;
    const createStage = parsed.data.lifecycle_stage ?? 'lead';

    // A new engagement cannot start at Ready for First Work or later: its gate has not been run, let alone passed.
    const createGate = await checkStageGate({ engagementId: null, from: null, to: createStage });
    if (!createGate.allowed) {
      return NextResponse.json({
        error: `${GATE_BLOCKED_ERROR}. Create the engagement at an earlier stage, then move it once the gate passes.`,
      }, { status: 409 });
    }

    const [client] = await db
      .select({ id: clients.id, archivedAt: clients.archivedAt })
      .from(clients)
      .where(eq(clients.id, clientId))
      .limit(1);

    if (!client) {
      return NextResponse.json({ error: 'Client not found' }, { status: 404 });
    }
    if (client.archivedAt) {
      return NextResponse.json({ error: 'Restore the archived client before opening an engagement', code: 'CLIENT_ARCHIVED' }, { status: 409 });
    }

    const [activeEngagement] = await db
      .select({ id: serviceEngagements.id })
      .from(serviceEngagements)
      .where(and(
        eq(serviceEngagements.clientId, clientId),
        eq(serviceEngagements.serviceType, serviceType),
        eq(serviceEngagements.status, 'active'),
      ))
      .limit(1);

    if (activeEngagement) {
      return NextResponse.json(
        { error: 'Client already has an active engagement for this service type' },
        { status: 409 },
      );
    }

    const now = new Date();
    const [created] = await db.insert(serviceEngagements).values({
      id: randomUUID(),
      clientId,
      serviceType,
      status: 'active',
      lifecycleStage: 'lead',
      openedAt: now,
      createdAt: now,
      updatedAt: now,
    }).returning();

    if (createStage === 'lead') {
      return NextResponse.json(formatEngagement(created), { status: 201 });
    }

    const outcome = await setEngagementStage({ engagementId: created.id, stage: createStage, now });
    if (outcome.result === 'not_found') {
      return NextResponse.json({ error: 'Service engagement not found' }, { status: 404 });
    }
    const [staged] = await db.select().from(serviceEngagements).where(eq(serviceEngagements.id, created.id)).limit(1);
    if (!staged) {
      return NextResponse.json({ error: 'Service engagement not found' }, { status: 404 });
    }

    return NextResponse.json(formatEngagement(staged), { status: 201 });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.service.engagements.error', error: error });
    return NextResponse.json({ error: 'Failed to create service engagement' }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest) {
  const adminUser = await requireCapability('agreements:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  }

  try {
    const parsed = await readJsonBody(request, stageChangeSchema);
    if (parsed.kind !== 'valid') return validationErrorResponse(parsed);
    const { id, lifecycle_stage: lifecycleStage } = parsed.data;

    const [engagement] = await db
      .select({ id: serviceEngagements.id, clientId: serviceEngagements.clientId, lifecycleStage: serviceEngagements.lifecycleStage })
      .from(serviceEngagements)
      .where(eq(serviceEngagements.id, id))
      .limit(1);

    if (!engagement) {
      return NextResponse.json({ error: 'Service engagement not found' }, { status: 404 });
    }

    const archived = await clientArchivedResponse(engagement.clientId);
    if (archived) return archived;

    const gate = await checkStageGate({ engagementId: id, from: engagement.lifecycleStage, to: lifecycleStage });
    if (!gate.allowed) {
      return NextResponse.json({
        error: GATE_BLOCKED_ERROR,
        blocking_checks: gate.reason === 'gate_blocked' ? gate.blockingChecks : [],
      }, { status: 409 });
    }

    const outcome = await setEngagementStage({ engagementId: id, stage: lifecycleStage, now: new Date(), expectedFrom: engagement.lifecycleStage });
    if (outcome.result === 'not_found') {
      return NextResponse.json({ error: 'Service engagement not found' }, { status: 404 });
    }
    if (outcome.result === 'stage_changed') {
      return NextResponse.json({ error: STAGE_CHANGED_MESSAGE, code: 'STAGE_CHANGED' }, { status: 409 });
    }

    const [updated] = await db
      .select()
      .from(serviceEngagements)
      .where(eq(serviceEngagements.id, id))
      .limit(1);

    if (!updated) {
      return NextResponse.json({ error: 'Service engagement not found' }, { status: 404 });
    }

    return NextResponse.json(formatEngagement(updated));
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.service.engagements.error', error: error });
    return NextResponse.json({ error: 'Failed to update service engagement' }, { status: 500 });
  }
}
