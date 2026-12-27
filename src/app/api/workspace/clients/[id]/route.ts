import { NextRequest, NextResponse } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { logServerEvent } from '@/lib/server-logger';
import { loadClientCoreFor, loadClientCreditDataFor } from '@/lib/client-workspace/loaders';
import { noEncryptedInput, readJsonBody, validationErrorResponse } from '@/lib/request-validation';
import { z } from 'zod';

import { setClientArchived, updateClient } from '@/lib/client-workspace/client-store';
import { optionalDate, optionalText, ssnLast4Field } from '@/lib/client-workspace/client-fields';
import { UnreadableEncryptedInputError } from '@/lib/db-encryption';

// Only the fields staff may edit from the contact card; anything else (stage, archived_at, ids, user_id, lead_id) is refused.
const clientUpdateSchema = z.object({
  first_name: noEncryptedInput(z.string().trim().min(1).max(200).optional()),
  last_name: noEncryptedInput(z.string().trim().min(1).max(200).optional()),
  email: z.string().trim().max(320).pipe(z.email()).optional(),
  phone: optionalText(50),
  notes: optionalText(5_000),
  street_address: optionalText(300),
  city: optionalText(100),
  state: optionalText(100),
  zip_code: optionalText(20),
  date_of_birth: optionalDate,
  ssn_last_4: ssnLast4Field,
  status: z.enum(['pending', 'active', 'paused', 'completed', 'cancelled']).optional(),
  assigned_to: optionalText(128),
}).strict();

const archiveSchema = z.object({ archived: z.boolean() }).strict();

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const adminUser = await requireCapability('clients:read');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  const { id } = await params;

  try {
    const core = await loadClientCoreFor({
      clientId: id,
      actorUserId: adminUser.id,
      route: request.nextUrl.pathname,
      requestId: request.headers.get('x-request-id') ?? 'unavailable',
    });

    if (!core) {
      return NextResponse.json({ error: 'Client not found' }, { status: 404 });
    }

    const creditData = await loadClientCreditDataFor(id);
    const { score_history, ...coreResponse } = core;

    return NextResponse.json({
      ...coreResponse,
      ...creditData,
      score_history,
    });
  } catch (error) {
    logServerEvent({
      level: 'error',
      event: 'client.read.failed',
      requestId: request.headers.get('x-request-id') ?? 'unavailable',
      route: request.nextUrl.pathname,
      method: request.method,
      status: 500,
      actorUserId: adminUser.id,
      resourceType: 'client_record',
      resourceId: id,
      error,
    });
    return NextResponse.json({ error: 'Failed to fetch client' }, { status: 500 });
  }
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const adminUser = await requireCapability('clients:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  const { id } = await params;

  try {
    const parsed = await readJsonBody(request, clientUpdateSchema);
    if (parsed.kind !== 'valid') {
      return validationErrorResponse(parsed);
    }
    const body = parsed.data;

    const outcome = await updateClient(id, {
      firstName: body.first_name,
      lastName: body.last_name,
      email: body.email,
      phone: body.phone,
      streetAddress: body.street_address,
      city: body.city,
      state: body.state,
      zipCode: body.zip_code,
      dateOfBirth: body.date_of_birth,
      ssnLast4: body.ssn_last_4,
      notes: body.notes,
      status: body.status,
      assignedTo: body.assigned_to,
    }, new Date());

    if (outcome.result === 'not_found') {
      return NextResponse.json({ error: 'Client not found' }, { status: 404 });
    }
    if (outcome.result === 'invalid_assignee') {
      return NextResponse.json({ error: 'Assigned staff member must be an active team member' }, { status: 400 });
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof UnreadableEncryptedInputError) {
      return NextResponse.json({ error: 'Invalid client details' }, { status: 400 });
    }
    logServerEvent({ level: 'error', event: 'server.app.api.admin.clients.id.error', error: error });
    return NextResponse.json({ error: 'Failed to update client' }, { status: 500 });
  }
}

async function archive(clientId: string, archived: boolean, actorUserId: string) {
  const outcome = await setClientArchived({ clientId, archived, actorUserId, now: new Date() });
  if (outcome.result === 'not_found') {
    return NextResponse.json({ error: 'Client not found' }, { status: 404 });
  }
  return NextResponse.json({ success: true, archived });
}

// Archive ({ archived: true }) or restore ({ archived: false }) a client. Archiving never deletes anything.
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const adminUser = await requireCapability('clients:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  const { id } = await params;

  try {
    const parsed = await readJsonBody(request, archiveSchema);
    if (parsed.kind !== 'valid') {
      return validationErrorResponse(parsed);
    }
    return await archive(id, parsed.data.archived, adminUser.id);
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.clients.id.error', error: error });
    return NextResponse.json({ error: 'Failed to update client' }, { status: 500 });
  }
}

// DELETE archives: a client row is never hard-deleted, so signed CROA agreements and billing records survive.
export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const adminUser = await requireCapability('clients:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  const { id } = await params;

  try {
    return await archive(id, true, adminUser.id);
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.clients.id.error', error: error });
    return NextResponse.json({ error: 'Failed to archive client' }, { status: 500 });
  }
}
