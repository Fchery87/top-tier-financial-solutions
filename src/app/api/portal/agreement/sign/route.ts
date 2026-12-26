import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db/client';
import { findPortalClientId } from '@/lib/portal/client';
import { clientAgreements, disclosureAcknowledgments, clients, tasks } from '@/db/schema';
import { and, eq, ilike, or } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { getPortalSessionUser } from '@/lib/portal-session';
import { headers } from 'next/headers';
import { logServerEvent } from '@/lib/server-logger';
import { decryptClientName } from '@/lib/client-display-identity';
import { lockTermsForAgreement } from '@/lib/client-fee-terms-store';
import { onAgreementExpired, onAgreementSigned } from '@/lib/client-requests/hooks';
import {
  AGREEMENT_SIGNING_PLACEHOLDERS_SET,
  escapeAgreementText,
  extractAgreementPlaceholders,
  fillAgreementTemplate,
} from '@/lib/agreement-content';
import { computeCancellationDeadline, formatCancellationDeadline } from '@/lib/client-agreements/business-days';
import { AGREEMENT_INITIAL_FIELDS } from '@/lib/service-agreement-template';

const ALLOWED_INITIAL_FIELDS: ReadonlySet<string> = new Set(AGREEMENT_INITIAL_FIELDS);
const INITIALS_KEY_PATTERN = /^[a-z0-9_]{1,64}$/;
const INITIALS_VALUE_PATTERN = /^[A-Za-z]{1,6}$/;
const DRAWN_SIGNATURE_PATTERN = /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/;
const MAX_TYPED_SIGNATURE_LENGTH = 200;
const MAX_DRAWN_SIGNATURE_LENGTH = 1_000_000;

class FeeTermsLockFailed extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

class AgreementNotPending extends Error {}

// POST - Sign an agreement (client-facing)
export async function POST(request: NextRequest) {
  try {
    const sessionUser = await getPortalSessionUser();
    if (!sessionUser) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const { 
      agreementId, 
      signatureData, 
      signatureType, 
      initials,
      disclosureAcknowledgments: disclosures 
    } = body;

    if (!agreementId || !signatureData) {
      return NextResponse.json({
        error: 'Agreement ID and signature are required'
      }, { status: 400 });
    }

    // Validate everything that reaches the signed HTML before touching the database.
    if (signatureType !== 'drawn' && signatureType !== 'typed') {
      return NextResponse.json({ error: 'Invalid signature type' }, { status: 400 });
    }
    if (typeof signatureData !== 'string' || signatureData.length > (signatureType === 'drawn' ? MAX_DRAWN_SIGNATURE_LENGTH : MAX_TYPED_SIGNATURE_LENGTH)) {
      return NextResponse.json({ error: 'Invalid signature' }, { status: 400 });
    }
    if (signatureType === 'drawn' && !DRAWN_SIGNATURE_PATTERN.test(signatureData)) {
      return NextResponse.json({ error: 'Invalid drawn signature' }, { status: 400 });
    }
    const validatedInitials: Array<[string, string]> = [];
    if (initials !== undefined && initials !== null) {
      if (typeof initials !== 'object' || Array.isArray(initials)) {
        return NextResponse.json({ error: 'Invalid initials' }, { status: 400 });
      }
      for (const [field, value] of Object.entries(initials as Record<string, unknown>)) {
        if (!INITIALS_KEY_PATTERN.test(field) || !ALLOWED_INITIAL_FIELDS.has(field) || typeof value !== 'string' || !INITIALS_VALUE_PATTERN.test(value)) {
          return NextResponse.json({ error: 'Invalid initials' }, { status: 400 });
        }
        validatedInitials.push([field, value]);
      }
    }

    // Find the client record for this user
    const clientId = await findPortalClientId(sessionUser.id);

    if (!clientId) {
      return NextResponse.json({ error: 'Client profile not found' }, { status: 404 });
    }

    // The signer's identity for the signature block.
    const [client] = await db
      .select({ firstName: clients.firstName, lastName: clients.lastName, email: clients.email })
      .from(clients)
      .where(eq(clients.id, clientId))
      .limit(1);
    if (!client) {
      return NextResponse.json({ error: 'Client profile not found' }, { status: 404 });
    }

    // Get the agreement and verify it belongs to this client
    const [agreement] = await db
      .select()
      .from(clientAgreements)
      .where(
        and(
          eq(clientAgreements.id, agreementId),
          eq(clientAgreements.clientId, clientId)
        )
      )
      .limit(1);

    if (!agreement) {
      return NextResponse.json({ error: 'Agreement not found' }, { status: 404 });
    }

    if (agreement.status === 'signed') {
      return NextResponse.json({ error: 'Agreement is already signed' }, { status: 400 });
    }

    if (agreement.status === 'cancelled' || agreement.status === 'expired') {
      return NextResponse.json({ error: 'Agreement is no longer valid' }, { status: 400 });
    }

    // Check if agreement has expired
    if (agreement.expiresAt && new Date(agreement.expiresAt) < new Date()) {
      await db
        .update(clientAgreements)
        .set({ status: 'expired', updatedAt: new Date() })
        .where(eq(clientAgreements.id, agreementId));
      // After the write; never fails the response.
      await onAgreementExpired(clientId, new Date());
      return NextResponse.json({ error: 'Agreement has expired' }, { status: 400 });
    }

    // Check stored placeholders before writing anything (including disclosure acknowledgments),
    // and before user-typed signature/initials enter the document.
    const storedPlaceholders = extractAgreementPlaceholders(agreement.content);
    const suppliedInitialFields = new Set(validatedInitials.map(([field]) => field));
    const missingInitials = storedPlaceholders.filter(
      (key) => ALLOWED_INITIAL_FIELDS.has(key) && !suppliedInitialFields.has(key),
    );
    if (missingInitials.length > 0) {
      return NextResponse.json({
        error: 'Please initial every required section before signing.',
        code: 'INITIALS_REQUIRED',
        missing_initials: missingInitials,
      }, { status: 400 });
    }

    const unfilledOtherPlaceholders = storedPlaceholders.filter(
      (key) => !AGREEMENT_SIGNING_PLACEHOLDERS_SET.has(key),
    );
    if (unfilledOtherPlaceholders.length > 0) {
      return NextResponse.json({
        error: 'This agreement is incomplete and cannot be signed. Please ask our team to send you a new copy.',
        code: 'AGREEMENT_INCOMPLETE',
      }, { status: 409 });
    }

    // Update disclosure acknowledgments
    if (disclosures && Array.isArray(disclosures)) {
      const headersList = await headers();
      const ipAddress = headersList.get('x-forwarded-for') || headersList.get('x-real-ip') || 'unknown';
      
      for (const disclosure of disclosures) {
        if (disclosure.acknowledged) {
          await db
            .update(disclosureAcknowledgments)
            .set({
              acknowledged: true,
              acknowledgedAt: new Date(),
              acknowledgerIpAddress: ipAddress,
            })
            .where(
              and(
                eq(disclosureAcknowledgments.agreementId, agreementId),
                eq(disclosureAcknowledgments.id, disclosure.id)
              )
            );
        }
      }
    }

    // Verify all disclosures are acknowledged
    const unacknowledged = await db
      .select()
      .from(disclosureAcknowledgments)
      .where(
        and(
          eq(disclosureAcknowledgments.agreementId, agreementId),
          eq(disclosureAcknowledgments.acknowledged, false)
        )
      );

    if (unacknowledged.length > 0) {
      return NextResponse.json({
        error: 'All disclosures must be acknowledged before signing',
        unacknowledged: unacknowledged.map(d => d.disclosureType),
      }, { status: 400 });
    }

    const headersList = await headers();
    const ipAddress = headersList.get('x-forwarded-for') || headersList.get('x-real-ip') || 'unknown';
    const userAgent = headersList.get('user-agent') || 'unknown';

    const signedAt = new Date();
    // CROA: before midnight of the 3rd business day; federal holidays skipped, end of day in American Samoa (Pago Pago) (business-days.ts)
    const cancellationDeadline = computeCancellationDeadline(signedAt);
    const signatureDateLabel = signedAt.toLocaleDateString('en-US', { timeZone: 'America/New_York' });
    const cancellationDeadlineLabel = formatCancellationDeadline(cancellationDeadline);

    const safeSignatureData = escapeAgreementText(signatureData);
    const safeUserAgent = escapeAgreementText(userAgent);
    const safeIpAddress = escapeAgreementText(ipAddress);

    // Add signature block
    const signatureBlock = `
      <div style="margin-top: 40px; padding: 20px; border-top: 2px solid #1a365d; background: #f8f9fa;">
        <h3 style="color: #1a365d; margin-top: 0;">ELECTRONIC SIGNATURE VERIFICATION</h3>
        <table style="width: 100%; font-size: 12px;">
          <tr>
            <td style="padding: 5px 0;"><strong>Signed By:</strong></td>
            <td>${escapeAgreementText(decryptClientName(client.firstName, client.lastName).fullName)}</td>
          </tr>
          <tr>
            <td style="padding: 5px 0;"><strong>Email:</strong></td>
            <td>${escapeAgreementText(client.email)}</td>
          </tr>
          <tr>
            <td style="padding: 5px 0;"><strong>Date/Time:</strong></td>
            <td>${signedAt.toLocaleString('en-US', { timeZone: 'America/New_York' })} ET</td>
          </tr>
          <tr>
            <td style="padding: 5px 0;"><strong>Signature Type:</strong></td>
            <td>${signatureType === 'drawn' ? 'Handwritten (Digital)' : 'Typed'}</td>
          </tr>
          <tr>
            <td style="padding: 5px 0;"><strong>IP Address:</strong></td>
            <td>${safeIpAddress}</td>
          </tr>
          <tr>
            <td style="padding: 5px 0;"><strong>Cancellation Deadline:</strong></td>
            <td style="color: #dc3545; font-weight: bold;">${escapeAgreementText(cancellationDeadlineLabel)}</td>
          </tr>
        </table>
        ${signatureType === 'drawn' 
          ? `<div style="margin-top: 15px;"><strong>Signature:</strong><br/><img src="${safeSignatureData}" alt="Client Signature" style="max-width: 300px; border: 1px solid #ccc; margin-top: 5px;" /></div>`
          : `<div style="margin-top: 15px;"><strong>Typed Signature:</strong><br/><span style="font-family: 'Brush Script MT', cursive; font-size: 28px; color: #1a365d;">${safeSignatureData}</span></div>`
        }
        <p style="font-size: 10px; color: #666; margin-top: 20px; border-top: 1px solid #ddd; padding-top: 10px;">
          This document was electronically signed in accordance with the U.S. Electronic Signatures in Global and National Commerce (ESIGN) Act.
          User Agent: ${safeUserAgent}
        </p>
      </div>
    `;

    // One-pass substitution for initials, client signature, signature date, and cancellation deadline.
    const signaturePlaceholderHtml = signatureType === 'drawn'
      ? `<img src="${safeSignatureData}" alt="Signature" style="max-width: 200px;" />`
      : `<span style="font-family: 'Brush Script MT', cursive; font-size: 24px;">${safeSignatureData}</span>`;
    const signingTrustedHtml: Record<string, string> = {
      client_signature: signaturePlaceholderHtml,
      signature_date: escapeAgreementText(signatureDateLabel),
      cancellation_deadline: escapeAgreementText(cancellationDeadlineLabel),
    };
    for (const [field, value] of validatedInitials) {
      signingTrustedHtml[field] = `<span style="display: inline-block; padding: 2px 8px; background: #d4edda; border: 1px solid #28a745; border-radius: 3px; font-weight: bold;">${escapeAgreementText(value)}</span>`;
    }
    const signedContent = fillAgreementTemplate(agreement.content, {}, signingTrustedHtml) + signatureBlock;

    // Sign the agreement and lock its fee terms atomically; a lock refusal rolls the signature back
    try {
      await db.transaction(async (tx) => {
        const updated = await tx
          .update(clientAgreements)
          .set({
            status: 'signed',
            content: signedContent,
            signedAt,
            signatureData: signatureType === 'typed' ? signatureData : 'drawn_signature',
            signatureType,
            signerIpAddress: ipAddress,
            signerUserAgent: userAgent,
            cancellationDeadline,
            updatedAt: new Date(),
          })
          .where(and(eq(clientAgreements.id, agreementId), eq(clientAgreements.status, 'pending')))
          .returning({ id: clientAgreements.id });
        if (updated.length === 0) throw new AgreementNotPending();
        const locked = await lockTermsForAgreement(tx, { agreementId, now: signedAt });
        if (locked.result === 'rejected') throw new FeeTermsLockFailed(locked.code, locked.error);
      });
    } catch (error) {
      if (error instanceof AgreementNotPending) {
        return NextResponse.json({ error: 'Agreement is already signed' }, { status: 409 });
      }
      if (error instanceof FeeTermsLockFailed) {
        return NextResponse.json({ error: error.message, code: error.code }, { status: 409 });
      }
      throw error;
    }

    // After the signing commit; the hook logs its own failure and never fails the signature.
    await onAgreementSigned(clientId, signedAt);

    // Automatically complete any "sign agreement" client tasks and create an internal follow-up task
    try {
      const statusNotDone = or(
        eq(tasks.status, 'todo'),
        eq(tasks.status, 'in_progress'),
        eq(tasks.status, 'review'),
      );

      const titleCondition = or(
        ilike(tasks.title, '%agreement%'),
        ilike(tasks.title, '%service agreement%'),
        ilike(tasks.title, '%sign%agreement%'),
      );

      await db
        .update(tasks)
        .set({ status: 'done', completedAt: signedAt, updatedAt: new Date() })
        .where(
          and(
            eq(tasks.clientId, clientId),
            eq(tasks.visibleToClient, true),
            statusNotDone,
            titleCondition,
          ),
        );

      const followUpTaskId = randomUUID();
      const now = new Date();

      await db.insert(tasks).values({
        id: followUpTaskId,
        clientId: clientId,
        assigneeId: null,
        createdById: null,
        title: 'Onboard client after agreement signed',
        description: 'Automatically created when the client signed the service agreement.',
        status: 'todo',
        priority: 'high',
        dueDate: null,
        completedAt: null,
        visibleToClient: false,
        isBlocking: false,
        createdAt: now,
        updatedAt: now,
      });
    } catch (taskError) {
      logServerEvent({ level: 'error', event: 'server.app.api.portal.agreement.sign.error', error: taskError });
    }

    return NextResponse.json({
      success: true,
      message: 'Agreement signed successfully',
      signed_at: signedAt.toISOString(),
      cancellation_deadline: cancellationDeadline.toISOString(),
      cancellation_deadline_label: formatCancellationDeadline(cancellationDeadline),
    });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.portal.agreement.sign.error', error: error });
    return NextResponse.json({ error: 'Failed to sign agreement' }, { status: 500 });
  }
}
