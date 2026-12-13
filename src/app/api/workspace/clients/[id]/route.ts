import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db/client';
import { clients } from '@/db/schema';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { eq } from 'drizzle-orm';
import { encryptClientData, type ClientEncryptionInput } from '@/lib/db-encryption';
import { logServerEvent } from '@/lib/server-logger';
import { recordAdminActivity } from '@/lib/admin-activity';
import { loadClientCoreFor, loadClientCreditDataFor } from '@/lib/client-workspace/loaders';
import { readJsonBody, validationErrorResponse } from '@/lib/request-validation';
import { z } from 'zod';

const clientUpdateSchema = z.object({
  first_name: z.string().trim().max(200).optional(),
  last_name: z.string().trim().max(200).optional(),
  email: z.string().trim().max(320).optional(),
  phone: z.string().trim().max(50).nullable().optional(),
  notes: z.string().trim().max(5_000).nullable().optional(),
  lead_id: z.uuid().nullable().optional(),
  user_id: z.string().trim().min(1).max(128).nullable().optional(),
  street_address: z.string().trim().max(300).nullable().optional(),
  city: z.string().trim().max(100).nullable().optional(),
  state: z.string().trim().max(100).nullable().optional(),
  zip_code: z.string().trim().max(20).nullable().optional(),
  date_of_birth: z.iso.date().nullable().optional(),
  ssn_last_4: z.string().trim().max(50).nullable().optional(),
  status: z.string().trim().min(1).max(50).optional(),
}).strict();

type ClientUpdateData = Partial<typeof clients.$inferInsert>;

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
    if (body.email !== undefined && !z.email().safeParse(body.email).success) {
      return NextResponse.json({ error: 'Invalid request payload' }, { status: 400 });
    }
    if (body.ssn_last_4 && !/^\d{4}$/.test(body.ssn_last_4)) {
      return NextResponse.json({ error: 'SSN last 4 must be exactly 4 digits' }, { status: 400 });
    }

    const now = new Date();

    const updateData: ClientUpdateData = { updatedAt: now };

    // Encrypt PII fields if they're being updated
    const fieldsToEncrypt: ClientEncryptionInput = {};

    if (body.first_name !== undefined) {
      fieldsToEncrypt.firstName = body.first_name;
    }
    if (body.last_name !== undefined) {
      fieldsToEncrypt.lastName = body.last_name;
    }
    if (body.phone !== undefined) {
      fieldsToEncrypt.phone = body.phone;
    }
    if (body.street_address !== undefined) {
      fieldsToEncrypt.streetAddress = body.street_address;
    }
    if (body.city !== undefined) {
      fieldsToEncrypt.city = body.city;
    }
    if (body.state !== undefined) {
      fieldsToEncrypt.state = body.state;
    }
    if (body.zip_code !== undefined) {
      fieldsToEncrypt.zipCode = body.zip_code;
    }
    if (body.date_of_birth !== undefined) {
      fieldsToEncrypt.dateOfBirth = body.date_of_birth;
    }
    if (body.ssn_last_4 !== undefined) {
      fieldsToEncrypt.ssnLast4 = body.ssn_last_4;
    }

    // Encrypt if there are PII fields to update
    if (Object.keys(fieldsToEncrypt).length > 0) {
      const encrypted = encryptClientData(fieldsToEncrypt);
      Object.assign(updateData, encrypted);
    }

    if (body.email !== undefined) updateData.email = body.email;
    if (body.status !== undefined) updateData.status = body.status;
    if (body.notes !== undefined) updateData.notes = body.notes;
    if (body.user_id !== undefined) updateData.userId = body.user_id;
    if (body.lead_id !== undefined) updateData.leadId = body.lead_id;

    await db
      .update(clients)
      .set(updateData)
      .where(eq(clients.id, id));

    return NextResponse.json({ success: true });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.clients.id.error', error: error });
    return NextResponse.json({ error: 'Failed to update client' }, { status: 500 });
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const adminUser = await requireCapability('clients:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  const { id } = await params;

  try {
    // The delete and its audit row commit together: no unaudited deletion, no audit row for a rolled-back one.
    await db.transaction(async (tx) => {
      const deleted = await tx.delete(clients).where(eq(clients.id, id)).returning({ id: clients.id });
      if (deleted.length === 0) return;
      await recordAdminActivity(tx, {
        actorUserId: adminUser.id,
        action: 'client_record.deleted',
        subjectType: 'client_record',
        subjectId: id,
      });
    });
    return NextResponse.json({ success: true });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.clients.id.error', error: error });
    return NextResponse.json({ error: 'Failed to delete client' }, { status: 500 });
  }
}
