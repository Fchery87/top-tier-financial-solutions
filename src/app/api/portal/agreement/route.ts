import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db/client';
import { clientAgreements, disclosureAcknowledgments } from '@/db/schema';
import { eq, and, desc, or } from 'drizzle-orm';
import { getPortalSessionUser } from '@/lib/portal-session';
import { findPortalClientId } from '@/lib/portal/client';
import { logServerEvent } from '@/lib/server-logger';
import { readAgreementContent } from '@/lib/db-encryption';
import { cancellationWindow } from '@/lib/client-agreements/cancellation-window';
import { effectiveCancellationDeadline, formatCancellationDeadline } from '@/lib/client-agreements/business-days';
import { findOpenCancellation } from '@/lib/client-agreements/open-cancellation';

// GET - Get client's pending or most recent agreement
export async function GET(_request: NextRequest) {
  try {
    const sessionUser = await getPortalSessionUser();
    if (!sessionUser) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // The same client the cancel and Overview routes act on (oldest client row of this user).
    const clientId = await findPortalClientId(sessionUser.id);

    if (!clientId) {
      return NextResponse.json({ 
        agreement: null,
        message: 'No client profile found. Please contact us to get started.' 
      });
    }

    // Get the most recent pending, signed or cancelled agreement
    const [agreement] = await db
      .select({
        id: clientAgreements.id,
        status: clientAgreements.status,
        content: clientAgreements.content,
        sent_at: clientAgreements.sentAt,
        expires_at: clientAgreements.expiresAt,
        signed_at: clientAgreements.signedAt,
        cancellation_deadline: clientAgreements.cancellationDeadline,
        cancelled_at: clientAgreements.cancelledAt,
      })
      .from(clientAgreements)
      .where(
        and(
          eq(clientAgreements.clientId, clientId),
          or(
            eq(clientAgreements.status, 'pending'),
            eq(clientAgreements.status, 'signed'),
            // A cancelled agreement stays visible so the client sees that the cancellation took effect.
            eq(clientAgreements.status, 'cancelled'),
          )
        )
      )
      .orderBy(desc(clientAgreements.createdAt))
      .limit(1);

    if (!agreement) {
      return NextResponse.json({ 
        agreement: null,
        message: 'No agreement found' 
      });
    }

    // Get disclosures for this agreement
    const disclosures = await db
      .select({
        id: disclosureAcknowledgments.id,
        disclosure_type: disclosureAcknowledgments.disclosureType,
        disclosure_text: disclosureAcknowledgments.disclosureText,
        acknowledged: disclosureAcknowledgments.acknowledged,
      })
      .from(disclosureAcknowledgments)
      .where(eq(disclosureAcknowledgments.agreementId, agreement.id));

    const contentRead = readAgreementContent(agreement.content);
    if (contentRead.unreadable) {
      logServerEvent({
        level: 'error',
        event: 'server.app.api.portal.agreement.content_unreadable',
        resourceType: 'client_agreement',
        resourceId: agreement.id,
      });
    }

    const now = new Date();
    const deadline = agreement.status === 'signed'
      ? effectiveCancellationDeadline({ signedAt: agreement.signed_at, cancellationDeadline: agreement.cancellation_deadline })
      : agreement.cancellation_deadline;
    return NextResponse.json({
      agreement: {
        id: agreement.id,
        status: agreement.status,
        content: contentRead.value,
        content_unreadable: contentRead.unreadable,
        sent_at: agreement.sent_at,
        expires_at: agreement.expires_at,
        signed_at: agreement.signed_at,
        cancellation_deadline: deadline,
        cancellation_deadline_label: deadline && agreement.status === 'signed' ? formatCancellationDeadline(deadline) : null,
        cancelled_at: agreement.cancelled_at,
        cancellation_window: cancellationWindow(
          { status: agreement.status, signedAt: agreement.signed_at, cancellationDeadline: agreement.cancellation_deadline },
          now,
        ),
        disclosures,
      },
      // A signed agreement still inside its window stays cancellable even when a newer agreement is pending.
      open_cancellation: await findOpenCancellation(clientId, now),
    });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.portal.agreement.error', error: error });
    return NextResponse.json({ error: 'Failed to fetch agreement' }, { status: 500 });
  }
}
