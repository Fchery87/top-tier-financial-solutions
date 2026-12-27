import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { db } from '@/db/client';
import { consultationRequests } from '@/db/schema';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { eq } from 'drizzle-orm';
import { logServerEvent } from '@/lib/server-logger';
import { recordAdminActivity } from '@/lib/admin-activity';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const user = await requireCapability('leads:read');
  if (!user) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  const { id } = await params;
  if (!z.uuid().safeParse(id).success) {
    return NextResponse.json({ error: 'Lead not found' }, { status: 404 });
  }

  try {
    const [lead] = await db.select().from(consultationRequests).where(eq(consultationRequests.id, id));

    if (!lead) {
      return NextResponse.json({ error: 'Lead not found' }, { status: 404 });
    }

    return NextResponse.json({
      id: lead.id,
      first_name: lead.firstName,
      last_name: lead.lastName,
      email: lead.email,
      phone_number: lead.phoneNumber,
      message: lead.message,
      source_page_slug: lead.sourcePageSlug,
      status: lead.status,
      requested_at: lead.requestedAt?.toISOString(),
      updated_at: lead.updatedAt?.toISOString(),
    });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.leads.id.error', error: error });
    return NextResponse.json({ error: 'Failed to fetch lead' }, { status: 500 });
  }
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const user = await requireCapability('leads:write');
  if (!user) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  const { id } = await params;
  if (!z.uuid().safeParse(id).success) {
    return NextResponse.json({ error: 'Lead not found' }, { status: 404 });
  }

  try {
    const body = await request.json();
    const updateData: Record<string, unknown> = { updatedAt: new Date() };

    if (body.status !== undefined) updateData.status = body.status;

    await db.update(consultationRequests).set(updateData).where(eq(consultationRequests.id, id));

    const [updated] = await db.select().from(consultationRequests).where(eq(consultationRequests.id, id));

    if (!updated) {
      return NextResponse.json({ error: 'Lead not found' }, { status: 404 });
    }

    return NextResponse.json({
      id: updated.id,
      first_name: updated.firstName,
      last_name: updated.lastName,
      email: updated.email,
      phone_number: updated.phoneNumber,
      message: updated.message,
      source_page_slug: updated.sourcePageSlug,
      status: updated.status,
      requested_at: updated.requestedAt?.toISOString(),
      updated_at: updated.updatedAt?.toISOString(),
    });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.leads.id.error', error: error });
    return NextResponse.json({ error: 'Failed to update lead' }, { status: 500 });
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const user = await requireCapability('leads:write');
  if (!user) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  const { id } = await params;
  if (!z.uuid().safeParse(id).success) {
    return NextResponse.json({ error: 'Lead not found' }, { status: 404 });
  }

  try {
    const found = await db.transaction(async (tx) => {
      const deleted = await tx.delete(consultationRequests).where(eq(consultationRequests.id, id)).returning({ id: consultationRequests.id });
      if (deleted.length === 0) return false;
      await recordAdminActivity(tx, {
        actorUserId: user.id,
        action: 'lead.deleted',
        subjectType: 'lead',
        subjectId: id,
      });
      return true;
    });

    if (!found) {
      return NextResponse.json({ error: 'Lead not found' }, { status: 404 });
    }

    return new NextResponse(null, { status: 204 });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.leads.id.error', error: error });
    return NextResponse.json({ error: 'Failed to delete lead' }, { status: 500 });
  }
}
