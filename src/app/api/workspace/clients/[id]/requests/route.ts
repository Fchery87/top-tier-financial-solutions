import { NextRequest, NextResponse } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/db/client';
import { clients, identityDocTypeEnum, serviceEngagements, type ClientRequest } from '@/db/schema';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { listClientRequests, openRequest } from '@/lib/client-requests/store';
import { logServerEvent } from '@/lib/server-logger';

type RouteContext = { params: Promise<{ id: string }> };

// Staff open document requests only; agreement and credit report requests are opened by the system.
const createBodySchema = z.object({
  kind: z.literal('upload_document'),
  documentType: z.enum(identityDocTypeEnum.enumValues),
  engagementId: z.string().min(1).nullish(),
});

function toResponse(request: ClientRequest) {
  return {
    id: request.id,
    kind: request.kind,
    status: request.status,
    document_type: request.documentType,
    dispute_round: request.disputeRound,
    service_engagement_id: request.serviceEngagementId,
    requested_at: request.requestedAt.toISOString(),
    requested_by_id: request.requestedById,
    reminders_sent: request.remindersSent,
    last_reminder_at: request.lastReminderAt?.toISOString() ?? null,
    escalated_at: request.escalatedAt?.toISOString() ?? null,
    fulfilled_at: request.fulfilledAt?.toISOString() ?? null,
    fulfilled_by_kind: request.fulfilledByKind,
  };
}

async function clientExists(id: string): Promise<boolean> {
  const [client] = await db.select({ id: clients.id }).from(clients).where(eq(clients.id, id)).limit(1);
  return Boolean(client);
}

export async function GET(_request: NextRequest, context: RouteContext) {
  const adminUser = await requireCapability('clients:read');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }
  const { id } = await context.params;

  try {
    if (!(await clientExists(id))) {
      return NextResponse.json({ error: 'Client not found' }, { status: 404 });
    }
    const requests = await listClientRequests(id);
    return NextResponse.json({ items: requests.map(toResponse) });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.clients.requests.list.error', error });
    return NextResponse.json({ error: 'Failed to fetch requests' }, { status: 500 });
  }
}

export async function POST(request: NextRequest, context: RouteContext) {
  const adminUser = await requireCapability('clients:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }
  const { id } = await context.params;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  const parsed = createBodySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json({ error: 'kind must be upload_document with a valid documentType' }, { status: 400 });
  }

  try {
    if (!(await clientExists(id))) {
      return NextResponse.json({ error: 'Client not found' }, { status: 404 });
    }
    const engagementId = parsed.data.engagementId ?? null;
    if (engagementId) {
      // The engagement must belong to the client in the URL.
      const [engagement] = await db
        .select({ id: serviceEngagements.id })
        .from(serviceEngagements)
        .where(and(eq(serviceEngagements.id, engagementId), eq(serviceEngagements.clientId, id)))
        .limit(1);
      if (!engagement) {
        return NextResponse.json({ error: 'Engagement not found for this client', code: 'ENGAGEMENT_NOT_FOUND' }, { status: 404 });
      }
    }

    const outcome = await openRequest({
      clientId: id,
      engagementId,
      kind: 'upload_document',
      documentType: parsed.data.documentType,
      requestedById: adminUser.id,
      now: new Date(),
    });
    if (outcome.result === 'exists') {
      return NextResponse.json({ error: 'This document has already been requested', code: 'REQUEST_EXISTS', id: outcome.id }, { status: 409 });
    }
    return NextResponse.json({ id: outcome.id }, { status: 201 });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.clients.requests.create.error', error });
    return NextResponse.json({ error: 'Failed to create request' }, { status: 500 });
  }
}
