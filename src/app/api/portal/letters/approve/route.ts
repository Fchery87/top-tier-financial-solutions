import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db/client';
import { findPortalClientId } from '@/lib/portal/client';
import { disputes, letterApprovals } from '@/db/schema';
import { headers } from 'next/headers';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { logServerEvent } from '@/lib/server-logger';
import { getPortalSessionUser } from '@/lib/portal-session';
import { encryptUserText, readableLetterContent } from '@/lib/db-encryption';
import { isRefusedUserText, PLAIN_TEXT_INPUT_ERROR } from '@/lib/request-validation';

async function getAuthenticatedUser() {
  return getPortalSessionUser();
}

const NOT_APPROVABLE = 'This letter has already been sent or withdrawn, so it cannot be approved.';
const UNREADABLE_LETTER = 'This letter cannot be shown right now, so it cannot be approved.';

/** Approval only applies to a letter that is still waiting to be sent. */
const AWAITING_SEND = ['draft', 'ready'];
const awaitingSend = (status: string | null) => status === null || AWAITING_SEND.includes(status);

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

    if (isRefusedUserText(signature_text)) {
      return NextResponse.json({ error: PLAIN_TEXT_INPUT_ERROR }, { status: 400 });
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

    const disputeId = approval ? approval.disputeId : dispute_id;
    const [dispute] = disputeId
      ? await db.select({ id: disputes.id, clientId: disputes.clientId, round: disputes.round, status: disputes.status, letterContent: disputes.letterContent })
        .from(disputes)
        .where(eq(disputes.id, disputeId))
        .limit(1)
      : [];

    if (!dispute || dispute.clientId !== clientId || (approval && approval.clientId !== clientId)) {
      return NextResponse.json({ error: 'Letter approval not found' }, { status: 404 });
    }

    // Idempotent: if already approved, just return success
    if (approval?.status === 'approved' && approval.approvedAt) {
      return NextResponse.json({ success: true, alreadyApproved: true });
    }

    if (!awaitingSend(dispute.status)) {
      return NextResponse.json({ error: NOT_APPROVABLE }, { status: 409 });
    }

    // Never allow a client to approve a letter whose stored text cannot be decrypted and read.
    if (dispute.letterContent !== undefined) {
      try {
        const readable = readableLetterContent(dispute.letterContent);
        if (!readable || !readable.trim()) {
          return NextResponse.json({ error: UNREADABLE_LETTER }, { status: 409 });
        }
      } catch (error) {
        logServerEvent({
          level: 'error',
          event: 'server.app.api.portal.letters.approve.letter_unreadable',
          resourceType: 'dispute_letter',
          resourceId: dispute.id,
          error,
        });
        return NextResponse.json({ error: UNREADABLE_LETTER }, { status: 409 });
      }
    }

    if (!approval) {
      [approval] = await db.insert(letterApprovals).values({
        id: crypto.randomUUID(),
        clientId,
        disputeId: dispute.id,
        round: dispute.round,
        status: 'pending',
      }).returning();
    }

    const headerList = await headers();
    const ip = headerList.get('x-forwarded-for')?.split(',')[0]?.trim() || null;
    const userAgent = headerList.get('user-agent') || null;
    const now = new Date();

    // The status is checked again in the write itself, so a send after the read above cannot be approved.
    const approved = await db
      .update(letterApprovals)
      .set({
        status: 'approved',
        approvalMethod: 'portal_click',
        signatureText: encryptUserText(signature_text || null),
        signatureIp: ip,
        signatureUserAgent: userAgent,
        approvedAt: now,
        rejectedAt: null,
        updatedAt: now,
      })
      .where(and(
        eq(letterApprovals.id, approval.id),
        sql`exists (select 1 from ${disputes} where ${disputes.id} = ${dispute.id} and ${disputes.clientId} = ${clientId} and (${disputes.status} is null or ${inArray(disputes.status, AWAITING_SEND)}))`,
      ))
      .returning({ id: letterApprovals.id });
    if (approved.length === 0) {
      return NextResponse.json({ error: NOT_APPROVABLE }, { status: 409 });
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.portal.letters.approve.error', error: error });
    return NextResponse.json({ error: 'Failed to approve letter' }, { status: 500 });
  }
}
