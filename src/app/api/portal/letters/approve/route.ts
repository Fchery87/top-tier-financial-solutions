import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db/client';
import { findPortalClientId } from '@/lib/portal/client';
import { disputes, letterApprovals } from '@/db/schema';
import { headers } from 'next/headers';
import { eq } from 'drizzle-orm';
import { logServerEvent } from '@/lib/server-logger';
import { getPortalSessionUser } from '@/lib/portal-session';

async function getAuthenticatedUser() {
  return getPortalSessionUser();
}

export async function POST(request: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const body = await request.json();
    const { approval_id, dispute_id, signature_text } = body as { approval_id?: string; dispute_id?: string; signature_text?: string };

    if (!approval_id && !dispute_id) {
      return NextResponse.json({ error: 'Missing approval_id' }, { status: 400 });
    }

    const clientId = await findPortalClientId(user.id);

    if (!clientId) {
      return NextResponse.json({ error: 'Client profile not found' }, { status: 404 });
    }

    let [approval] = approval_id ? await db
      .select()
      .from(letterApprovals)
      .where(eq(letterApprovals.id, approval_id))
      .limit(1) : [];

    if (!approval && dispute_id) {
      const [dispute] = await db.select({ id: disputes.id, clientId: disputes.clientId, round: disputes.round })
        .from(disputes)
        .where(eq(disputes.id, dispute_id))
        .limit(1);
      if (!dispute || dispute.clientId !== clientId) {
        return NextResponse.json({ error: 'Letter approval not found' }, { status: 404 });
      }
      [approval] = await db.insert(letterApprovals).values({
        id: crypto.randomUUID(),
        clientId,
        disputeId: dispute.id,
        round: dispute.round,
        status: 'pending',
      }).returning();
    }

    if (!approval || approval.clientId !== clientId) {
      return NextResponse.json({ error: 'Letter approval not found' }, { status: 404 });
    }

    // Idempotent: if already approved, just return success
    if (approval.status === 'approved' && approval.approvedAt) {
      return NextResponse.json({ success: true, alreadyApproved: true });
    }

    const headerList = await headers();
    const ip = headerList.get('x-forwarded-for')?.split(',')[0]?.trim() || null;
    const userAgent = headerList.get('user-agent') || null;
    const now = new Date();

    await db
      .update(letterApprovals)
      .set({
        status: 'approved',
        approvalMethod: 'portal_click',
        signatureText: signature_text || null,
        signatureIp: ip,
        signatureUserAgent: userAgent,
        approvedAt: now,
        rejectedAt: null,
        updatedAt: now,
      })
      .where(eq(letterApprovals.id, approval.id));

    return NextResponse.json({ success: true });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.portal.letters.approve.error', error: error });
    return NextResponse.json({ error: 'Failed to approve letter' }, { status: 500 });
  }
}
