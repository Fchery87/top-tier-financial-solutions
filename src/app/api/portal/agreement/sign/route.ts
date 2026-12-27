import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db/client';
import { findPortalClientId } from '@/lib/portal/client';
import { clientAgreements, disclosureAcknowledgments, clients, tasks } from '@/db/schema';
import { and, eq, ilike, isNull, or } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { getPortalSessionUser } from '@/lib/portal-session';
import { headers } from 'next/headers';
import { logServerEvent } from '@/lib/server-logger';
import { DECRYPTION_FAILED, encryptAgreementContent, encryptUserText, readAgreementContent, readAgreementField } from '@/lib/db-encryption';
import { isRefusedUserText, PLAIN_TEXT_INPUT_ERROR } from '@/lib/request-validation';
import { decryptClientName } from '@/lib/client-display-identity';
import { lockTermsForAgreement } from '@/lib/client-fee-terms-store';
import { onAgreementExpired, onAgreementSigned } from '@/lib/client-requests/hooks';
import {
  escapeAgreementText,
  extractAgreementPlaceholders,
  fillAgreementTemplate,
  hasUnfilledAgreementPlaceholders,
} from '@/lib/agreement-content';
import { computeCancellationDeadline, formatCancellationDeadline } from '@/lib/client-agreements/business-days';
import { AGREEMENT_INITIAL_FIELDS } from '@/lib/service-agreement-template';
import { isTypedSignatureValid } from '@/lib/typed-signature';

const ALLOWED_INITIAL_FIELDS: ReadonlySet<string> = new Set(AGREEMENT_INITIAL_FIELDS);
const INITIALS_KEY_PATTERN = /^[a-z0-9_]{1,64}$/;
const INITIALS_VALUE_PATTERN = /^[A-Za-z]{1,6}$/;
const DRAWN_SIGNATURE_PATTERN = /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/;
const MAX_TYPED_SIGNATURE_LENGTH = 200;
const MAX_DRAWN_SIGNATURE_LENGTH = 1_000_000;
const DRAWN_SIGNATURE_TEXT = 'Signed electronically (drawn signature)';

class FeeTermsLockFailed extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

class AgreementNotPending extends Error {}

class SignRefusal extends Error {
  constructor(readonly status: number, readonly body: Record<string, unknown>) {
    super(typeof body.error === 'string' ? body.error : 'Sign refused');
  }
}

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
    if (isRefusedUserText(signatureData)) {
      return NextResponse.json({ error: PLAIN_TEXT_INPUT_ERROR }, { status: 400 });
    }
    if (signatureType === 'drawn' && !DRAWN_SIGNATURE_PATTERN.test(signatureData)) {
      return NextResponse.json({ error: 'Invalid drawn signature' }, { status: 400 });
    }
    const normalizedSignatureData = signatureType === 'typed' ? signatureData.trim() : signatureData;
    if (signatureType === 'typed' && !isTypedSignatureValid(normalizedSignatureData)) {
      return NextResponse.json({ error: 'Typed signature must have at least 3 visible characters' }, { status: 400 });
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

    const decryptedName = decryptClientName(client.firstName, client.lastName);
    const signerName = (decryptedName.fullName ?? '').trim();
    if (
      decryptedName.firstName === DECRYPTION_FAILED
      || decryptedName.lastName === DECRYPTION_FAILED
      || signerName === ''
      || signerName.includes(DECRYPTION_FAILED)
    ) {
      logServerEvent({
        level: 'error',
        event: 'server.app.api.portal.agreement.sign.client_name_unreadable',
        resourceType: 'client',
        resourceId: clientId,
      });
      return NextResponse.json({
        error: 'We could not verify your account details to complete signing. Please contact our team for assistance.',
        code: 'CLIENT_PII_UNREADABLE',
      }, { status: 500 });
    }

    const headersList = await headers();
    const ipAddress = headersList.get('x-forwarded-for') || headersList.get('x-real-ip') || 'unknown';
    const userAgent = headersList.get('user-agent') || 'unknown';

    const safeSignatureData = escapeAgreementText(normalizedSignatureData);
    const safeDrawnSignatureText = escapeAgreementText(DRAWN_SIGNATURE_TEXT);
    const safeUserAgent = escapeAgreementText(userAgent);
    const safeIpAddress = escapeAgreementText(ipAddress);
    const safeSignerName = escapeAgreementText(signerName);
    const safeClientEmail = escapeAgreementText(client.email);

    // Lock the agreement row FOR UPDATE first (matching cancel-store.ts and lockTermsForAgreement to prevent
    // deadlocks), then run all status, expiry, completeness, disclosure, signing, and fee-terms lock steps
    // in one transaction so any refusal rolls back every write (including disclosure acknowledgments).
    let outcome:
      | { kind: 'expired'; changed: boolean; at: Date }
      | { kind: 'signed'; signedAt: Date; cancellationDeadline: Date };

    try {
      outcome = await db.transaction(async (tx) => {
        const [agreement] = await tx
          .select()
          .from(clientAgreements)
          .where(
            and(
              eq(clientAgreements.id, agreementId),
              eq(clientAgreements.clientId, clientId),
            ),
          )
          .limit(1)
          .for('update');

        if (!agreement) {
          throw new SignRefusal(404, { error: 'Agreement not found' });
        }

        if (agreement.status === 'signed') {
          throw new SignRefusal(400, { error: 'Agreement is already signed' });
        }

        if (agreement.status !== 'pending') {
          throw new SignRefusal(400, { error: 'Agreement is no longer valid' });
        }

        const now = new Date();
        if (agreement.expiresAt && new Date(agreement.expiresAt) < now) {
          const expired = await tx
            .update(clientAgreements)
            .set({ status: 'expired', updatedAt: now })
            .where(and(eq(clientAgreements.id, agreementId), eq(clientAgreements.status, 'pending')))
            .returning({ id: clientAgreements.id });
          return { kind: 'expired' as const, changed: expired.length > 0, at: now };
        }

        // Decrypt the locked agreement content and fee terms snapshot byte-for-byte before checking placeholders or writing.
        const contentRead = readAgreementContent(agreement.content);
        const feeTermsRead = readAgreementField(agreement.feeTermsSnapshot);
        // A signature already stored but unreadable is never overwritten: it may be the only record of an earlier signing.
        const signatureRead = readAgreementField(agreement.signatureData);
        if (contentRead.unreadable || feeTermsRead.unreadable || signatureRead.unreadable) {
          logServerEvent({
            level: 'error',
            event: 'server.app.api.portal.agreement.sign.unreadable',
            resourceType: 'client_agreement',
            resourceId: agreementId,
          });
          throw new SignRefusal(409, {
            error: 'This agreement cannot be read right now and cannot be signed. Please ask our team to send you a new copy.',
            code: 'AGREEMENT_UNREADABLE',
          });
        }
        const plainContent = contentRead.value;

        // Check stored placeholders on the locked content before writing disclosures or signature.
        const storedPlaceholders = extractAgreementPlaceholders(plainContent);
        const suppliedInitialFields = new Set(validatedInitials.map(([field]) => field));
        const missingInitials = storedPlaceholders.filter(
          (key) => ALLOWED_INITIAL_FIELDS.has(key) && !suppliedInitialFields.has(key),
        );
        if (missingInitials.length > 0) {
          throw new SignRefusal(400, {
            error: 'Please initial every required section before signing.',
            code: 'INITIALS_REQUIRED',
            missing_initials: missingInitials,
          });
        }

        if (hasUnfilledAgreementPlaceholders(plainContent)) {
          throw new SignRefusal(409, {
            error: 'This agreement is incomplete and cannot be signed. Please ask our team to send you a new copy.',
            code: 'AGREEMENT_INCOMPLETE',
          });
        }

        // Update disclosure acknowledgments inside the transaction.
        if (disclosures && Array.isArray(disclosures)) {
          for (const disclosure of disclosures) {
            if (disclosure && typeof disclosure === 'object' && disclosure.acknowledged === true && typeof disclosure.id === 'string') {
              await tx
                .update(disclosureAcknowledgments)
                .set({
                  acknowledged: true,
                  acknowledgedAt: now,
                  acknowledgerIpAddress: ipAddress,
                })
                .where(
                  and(
                    eq(disclosureAcknowledgments.agreementId, agreementId),
                    eq(disclosureAcknowledgments.id, disclosure.id),
                  ),
                );
            }
          }
        }

        // Verify all disclosures are acknowledged inside the transaction; refusal rolls back any updates above.
        const unacknowledged = await tx
          .select()
          .from(disclosureAcknowledgments)
          .where(
            and(
              eq(disclosureAcknowledgments.agreementId, agreementId),
              or(eq(disclosureAcknowledgments.acknowledged, false), isNull(disclosureAcknowledgments.acknowledged)),
            ),
          );

        if (unacknowledged.length > 0) {
          throw new SignRefusal(400, {
            error: 'All disclosures must be acknowledged before signing',
            unacknowledged: unacknowledged.map((d) => d.disclosureType),
          });
        }

        const signedAt = now;
        // CROA: before midnight of the 3rd business day; federal holidays skipped, end of day in American Samoa (Pago Pago) (business-days.ts)
        const cancellationDeadline = computeCancellationDeadline(signedAt);
        const signatureDateLabel = signedAt.toLocaleDateString('en-US', { timeZone: 'America/New_York' });
        const cancellationDeadlineLabel = formatCancellationDeadline(cancellationDeadline);

        const signatureBlock = `
      <div style="margin-top: 40px; padding: 20px; border-top: 2px solid #1a365d; background: #f8f9fa;">
        <h3 style="color: #1a365d; margin-top: 0;">ELECTRONIC SIGNATURE VERIFICATION</h3>
        <table style="width: 100%; font-size: 12px;">
          <tr>
            <td style="padding: 5px 0;"><strong>Signed By:</strong></td>
            <td>${safeSignerName}</td>
          </tr>
          <tr>
            <td style="padding: 5px 0;"><strong>Email:</strong></td>
            <td>${safeClientEmail}</td>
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
          ? `<div style="margin-top: 15px;"><strong>Signature:</strong><br/><img src="${safeSignatureData}" alt="Client Signature" style="max-width: 300px; border: 1px solid #ccc; margin-top: 5px;" /><p style="font-size: 12px; color: #1a365d; margin: 6px 0 0 0;">${safeDrawnSignatureText}</p></div>`
          : `<div style="margin-top: 15px;"><strong>Typed Signature:</strong><br/><span style="font-family: 'Brush Script MT', cursive; font-size: 28px; color: #1a365d;">${safeSignatureData}</span></div>`
        }
        <p style="font-size: 10px; color: #666; margin-top: 20px; border-top: 1px solid #ddd; padding-top: 10px;">
          This document was electronically signed in accordance with the U.S. Electronic Signatures in Global and National Commerce (ESIGN) Act.
          User Agent: ${safeUserAgent}
        </p>
      </div>
    `;

        // One-pass substitution on the LOCKED agreement content for initials, client signature, signature date, and cancellation deadline.
        const signaturePlaceholderHtml = signatureType === 'drawn'
          ? `<img src="${safeSignatureData}" alt="Signature" style="max-width: 200px;" /> <em style="font-size: 14px; color: #1a365d;">${safeDrawnSignatureText}</em>`
          : `<span style="font-family: 'Brush Script MT', cursive; font-size: 24px;">${safeSignatureData}</span>`;
        const signingTrustedHtml: Record<string, string> = {
          client_signature: signaturePlaceholderHtml,
          signature_date: escapeAgreementText(signatureDateLabel),
          cancellation_deadline: escapeAgreementText(cancellationDeadlineLabel),
        };
        for (const [field, value] of validatedInitials) {
          signingTrustedHtml[field] = `<span style="display: inline-block; padding: 2px 8px; background: #d4edda; border: 1px solid #28a745; border-radius: 3px; font-weight: bold;">${escapeAgreementText(value)}</span>`;
        }
        const signedContent = fillAgreementTemplate(plainContent, {}, signingTrustedHtml) + signatureBlock;

        const updated = await tx
          .update(clientAgreements)
          .set({
            status: 'signed',
            content: encryptAgreementContent(signedContent),
            signedAt,
            signatureData: encryptUserText(signatureType === 'typed' ? normalizedSignatureData : 'drawn_signature'),
            signatureType,
            signerIpAddress: ipAddress,
            signerUserAgent: userAgent,
            cancellationDeadline,
            updatedAt: signedAt,
          })
          .where(and(eq(clientAgreements.id, agreementId), eq(clientAgreements.status, 'pending')))
          .returning({ id: clientAgreements.id });
        if (updated.length === 0) throw new AgreementNotPending();

        const locked = await lockTermsForAgreement(tx, { agreementId, now: signedAt });
        if (locked.result === 'rejected') throw new FeeTermsLockFailed(locked.code, locked.error);

        return { kind: 'signed' as const, signedAt, cancellationDeadline };
      });
    } catch (error) {
      if (error instanceof SignRefusal) {
        return NextResponse.json(error.body, { status: error.status });
      }
      if (error instanceof AgreementNotPending) {
        return NextResponse.json({ error: 'Agreement is already signed' }, { status: 409 });
      }
      if (error instanceof FeeTermsLockFailed) {
        return NextResponse.json({ error: error.message, code: error.code }, { status: 409 });
      }
      throw error;
    }

    if (outcome.kind === 'expired') {
      if (outcome.changed) await onAgreementExpired(clientId, outcome.at);
      return NextResponse.json({ error: 'Agreement has expired' }, { status: 400 });
    }

    const { signedAt, cancellationDeadline } = outcome;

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
