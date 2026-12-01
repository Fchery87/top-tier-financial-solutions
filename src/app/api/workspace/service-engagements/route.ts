import { randomUUID } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/db/client';
import { clients, engagementLifecycleStageEnum, serviceEngagements } from '@/db/schema';
import { setEngagementStage } from '@/lib/client-workspace/stages';
import { checkStageGate } from '@/lib/client-workspace/stage-gate';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { logServerEvent } from '@/lib/server-logger';

const lifecycleStageSchema = z.enum(engagementLifecycleStageEnum.enumValues);

const allowedServiceTypes = new Set(['credit_audit', 'credit_restoration']);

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
    const body = await request.json();
    const clientId = body.client_id;
    const serviceType = body.service_type;

    if (!clientId || !serviceType) {
      return NextResponse.json({ error: 'Client ID and service type are required' }, { status: 400 });
    }

    if (!allowedServiceTypes.has(serviceType)) {
      return NextResponse.json({ error: 'Invalid service type' }, { status: 400 });
    }

    const parsedCreateStage = lifecycleStageSchema.safeParse(body.lifecycle_stage ?? 'lead');
    if (!parsedCreateStage.success) {
      return NextResponse.json({ error: 'Invalid lifecycle stage' }, { status: 400 });
    }

    // A new engagement cannot start at Ready for First Work or later: its gate has not been run, let alone passed.
    const createGate = await checkStageGate({ engagementId: null, from: null, to: parsedCreateStage.data });
    if (!createGate.allowed) {
      return NextResponse.json({
        error: `${GATE_BLOCKED_ERROR}. Create the engagement at an earlier stage, then move it once the gate passes.`,
      }, { status: 409 });
    }

    const [client] = await db
      .select({ id: clients.id })
      .from(clients)
      .where(eq(clients.id, clientId))
      .limit(1);

    if (!client) {
      return NextResponse.json({ error: 'Client not found' }, { status: 404 });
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

    if (parsedCreateStage.data === 'lead') {
      return NextResponse.json(formatEngagement(created), { status: 201 });
    }

    const outcome = await setEngagementStage({ engagementId: created.id, stage: parsedCreateStage.data, now });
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
    const body = await request.json();
    const id = body.id;

    if (!id || !body.lifecycle_stage) {
      return NextResponse.json({ error: 'Engagement ID and lifecycle stage are required' }, { status: 400 });
    }

    const parsedStage = lifecycleStageSchema.safeParse(body.lifecycle_stage);
    if (!parsedStage.success) {
      return NextResponse.json({ error: 'Invalid lifecycle stage' }, { status: 400 });
    }
    const lifecycleStage = parsedStage.data;

    const [engagement] = await db
      .select({ id: serviceEngagements.id, lifecycleStage: serviceEngagements.lifecycleStage })
      .from(serviceEngagements)
      .where(eq(serviceEngagements.id, id))
      .limit(1);

    if (!engagement) {
      return NextResponse.json({ error: 'Service engagement not found' }, { status: 404 });
    }

    const gate = await checkStageGate({ engagementId: id, from: engagement.lifecycleStage, to: lifecycleStage });
    if (!gate.allowed) {
      return NextResponse.json({
        error: GATE_BLOCKED_ERROR,
        blocking_checks: gate.reason === 'gate_blocked' ? gate.blockingChecks : [],
      }, { status: 409 });
    }

    const outcome = await setEngagementStage({ engagementId: id, stage: lifecycleStage, now: new Date() });
    if (outcome.result === 'not_found') {
      return NextResponse.json({ error: 'Service engagement not found' }, { status: 404 });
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
