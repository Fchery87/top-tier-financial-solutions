import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db/client';
import { agreementStatusEnum, agreementTemplates, clientAgreements, disclosureAcknowledgments } from '@/db/schema';
import { and, eq, inArray } from 'drizzle-orm';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { logServerEvent } from '@/lib/server-logger';
import { recordSensitiveRead } from '@/lib/sensitive-read-audit';
import { recordAdminActivity } from '@/lib/admin-activity';
import { onAgreementCancelled, onAgreementExpired } from '@/lib/client-requests/hooks';
import { encryptUserText, readAgreementContent, readAgreementField, readableOptionalTextOrNotice, UNREADABLE_REASON_TEXT, UnreadableEncryptedInputError } from '@/lib/db-encryption';
import { isRefusedUserText, PLAIN_TEXT_INPUT_ERROR } from '@/lib/request-validation';

type AgreementStatus = (typeof agreementStatusEnum.enumValues)[number];
const AGREEMENT_STATUSES: ReadonlySet<string> = new Set(agreementStatusEnum.enumValues);
const PROTECTED_AGREEMENT_STATUSES: ReadonlySet<string> = new Set(['signed', 'cancelled']);
const ALLOWED_FROM_STATUSES: Readonly<Partial<Record<AgreementStatus, ReadonlyArray<AgreementStatus>>>> = {
  cancelled: ['pending', 'signed', 'expired'],
  expired: ['pending'],
};

function isForeignKeyViolation(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let current: unknown = error; current && typeof current === 'object' && !seen.has(current); current = (current as { cause?: unknown }).cause) {
    seen.add(current);
    if ((current as { code?: unknown }).code === '23503') return true;
  }
  return false;
}

// GET - Get single agreement template or client agreement
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const adminUser = await requireCapability('agreements:read');
    if (!adminUser) {
      return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));
    }

    const { id } = await params;
    const { searchParams } = new URL(request.url);
    const type = searchParams.get('type') || 'template';

    if (type === 'template') {
      const template = await db
        .select()
        .from(agreementTemplates)
        .where(eq(agreementTemplates.id, id))
        .limit(1);

      if (!template.length) {
        return NextResponse.json({ error: 'Template not found' }, { status: 404 });
      }

      return NextResponse.json(template[0]);
    } else {
      // Get client agreement with disclosures
      const agreement = await db
        .select()
        .from(clientAgreements)
        .where(eq(clientAgreements.id, id))
        .limit(1);

      if (!agreement.length) {
        return NextResponse.json({ error: 'Agreement not found' }, { status: 404 });
      }

      const disclosures = await db
        .select()
        .from(disclosureAcknowledgments)
        .where(eq(disclosureAcknowledgments.agreementId, id));

      const row = agreement[0];
      const contentRead = readAgreementContent(row.content);
      const signatureRead = readAgreementField(row.signatureData);
      const feeTermsRead = readAgreementField(row.feeTermsSnapshot);
      if (contentRead.unreadable || signatureRead.unreadable || feeTermsRead.unreadable) {
        logServerEvent({
          level: 'error',
          event: 'server.app.api.admin.agreements.id.unreadable',
          resourceType: 'client_agreement',
          resourceId: id,
        });
      }

      await recordSensitiveRead(db, {
        actorUserId: adminUser.id,
        route: '/api/workspace/agreements/[id]',
        requestId: request.headers.get('x-request-id') ?? crypto.randomUUID(),
        kind: 'client_record',
        clientId: row.clientId,
      });

      return NextResponse.json({
        ...row,
        content: contentRead.value,
        content_unreadable: contentRead.unreadable,
        signatureData: signatureRead.value,
        signature_data_unreadable: signatureRead.unreadable,
        feeTermsSnapshot: feeTermsRead.value,
        fee_terms_snapshot_unreadable: feeTermsRead.unreadable,
        cancellationReason: readableOptionalTextOrNotice(row.cancellationReason, UNREADABLE_REASON_TEXT),
        disclosures,
      });
    }
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.agreements.id.error', error: error });
    return NextResponse.json({ error: 'Failed to fetch agreement' }, { status: 500 });
  }
}

// PUT - Update agreement template or client agreement
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const body = await request.json().catch(() => null);
    const capability = body?.type === 'template' || !body ? 'templates:write' : 'agreements:write';
    const adminUser = await requireCapability(capability);
    if (!adminUser) {
      return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));
    }
    if (!body) {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const { id } = await params;
    const { type } = body;

    if (type === 'template') {
      const { name, content, requiredDisclosures, cancellationPeriodDays, isActive, version } = body;

      const [updated] = await db
        .update(agreementTemplates)
        .set({
          ...(name && { name }),
          ...(content && { content }),
          ...(requiredDisclosures && { requiredDisclosures: JSON.stringify(requiredDisclosures) }),
          ...(cancellationPeriodDays !== undefined && { cancellationPeriodDays }),
          ...(isActive !== undefined && { isActive }),
          ...(version && { version }),
          updatedAt: new Date(),
        })
        .where(eq(agreementTemplates.id, id))
        .returning({ id: agreementTemplates.id });

      if (!updated) {
        return NextResponse.json({ error: 'Template not found' }, { status: 404 });
      }

      return NextResponse.json({ message: 'Template updated successfully' });
    } else {
      // Update client agreement status (e.g., cancel or expire)
      const { status, cancellationReason } = body;
      if (status === 'signed') {
        return NextResponse.json({
          error: "Staff cannot mark an agreement signed. Signing happens only through the client's portal signing flow, which records the signed date and cancellation deadline.",
        }, { status: 400 });
      }
      if (typeof status !== 'string' || !AGREEMENT_STATUSES.has(status)) {
        return NextResponse.json({ error: 'Invalid agreement status' }, { status: 400 });
      }
      if (cancellationReason !== undefined && cancellationReason !== null
        && (typeof cancellationReason !== 'string' || cancellationReason.length > 1000)) {
        return NextResponse.json({ error: 'Invalid cancellation reason' }, { status: 400 });
      }
      if (isRefusedUserText(cancellationReason)) {
        return NextResponse.json({ error: PLAIN_TEXT_INPUT_ERROR }, { status: 400 });
      }

      const targetStatus = status as AgreementStatus;
      const allowedFrom = ALLOWED_FROM_STATUSES[targetStatus];
      if (!allowedFrom || allowedFrom.length === 0) {
        const [existing] = await db
          .select({ id: clientAgreements.id })
          .from(clientAgreements)
          .where(eq(clientAgreements.id, id))
          .limit(1);
        if (!existing) {
          return NextResponse.json({ error: 'Agreement not found' }, { status: 404 });
        }
        return NextResponse.json({
          error: 'This agreement cannot be moved to that status. Send a new agreement instead.',
          code: 'AGREEMENT_STATUS_LOCKED',
        }, { status: 409 });
      }

      const now = new Date();
      const updateData: Record<string, unknown> = {
        status: targetStatus,
        updatedAt: now,
      };
      if (targetStatus === 'cancelled') {
        updateData.cancelledAt = now;
        updateData.cancellationReason = encryptUserText(cancellationReason || 'Cancelled by admin');
      }

      const [updated] = await db
        .update(clientAgreements)
        .set(updateData)
        .where(and(eq(clientAgreements.id, id), inArray(clientAgreements.status, [...allowedFrom])))
        .returning({ clientId: clientAgreements.clientId });

      if (!updated) {
        const [existing] = await db
          .select({ id: clientAgreements.id })
          .from(clientAgreements)
          .where(eq(clientAgreements.id, id))
          .limit(1);
        if (!existing) {
          return NextResponse.json({ error: 'Agreement not found' }, { status: 404 });
        }
        return NextResponse.json({
          error: 'This agreement status cannot be changed as requested.',
          code: 'AGREEMENT_STATUS_LOCKED',
        }, { status: 409 });
      }

      // After the write; the hooks log their own failures and never fail the update.
      if (targetStatus === 'cancelled') await onAgreementCancelled(updated.clientId, now);
      if (targetStatus === 'expired') await onAgreementExpired(updated.clientId, now);

      return NextResponse.json({ message: 'Agreement updated successfully' });
    }
  } catch (error) {
    if (error instanceof UnreadableEncryptedInputError) {
      return NextResponse.json({ error: 'Invalid cancellation reason' }, { status: 400 });
    }
    logServerEvent({ level: 'error', event: 'server.app.api.admin.agreements.id.error', error: error });
    return NextResponse.json({ error: 'Failed to update agreement' }, { status: 500 });
  }
}

// DELETE - Delete agreement template
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const type = new URL(request.url).searchParams.get('type') || 'template';
    const capability = type === 'template' ? 'templates:write' : 'agreements:write';
    const adminUser = await requireCapability(capability);
    if (!adminUser) {
      return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));
    }

    const { id } = await params;

    if (type === 'template') {
      await db.transaction(async (tx) => {
        const deleted = await tx.delete(agreementTemplates).where(eq(agreementTemplates.id, id)).returning({ id: agreementTemplates.id });
        if (deleted.length === 0) return;
        await recordAdminActivity(tx, {
          actorUserId: adminUser.id,
          action: 'agreement_template.deleted',
          subjectType: 'agreement_template',
          subjectId: id,
        });
      });
      return NextResponse.json({ message: 'Template deleted successfully' });
    } else {
      // A signed or cancelled agreement is a CROA record and is never deleted. An unsigned one is deleted with its
      // disclosures (that foreign key is RESTRICT, so they go first), audited in the same transaction.
      const outcome = await db.transaction(async (tx) => {
        const [agreement] = await tx
          .select({ status: clientAgreements.status })
          .from(clientAgreements)
          .where(eq(clientAgreements.id, id))
          .for('update');
        if (!agreement) return 'missing' as const;
        if (agreement.status && PROTECTED_AGREEMENT_STATUSES.has(agreement.status)) return 'protected' as const;
        // A client's acknowledgment of a CROA disclosure is evidence even when the agreement was never signed.
        const [acknowledged] = await tx
          .select({ id: disclosureAcknowledgments.id })
          .from(disclosureAcknowledgments)
          .where(and(eq(disclosureAcknowledgments.agreementId, id), eq(disclosureAcknowledgments.acknowledged, true)))
          .limit(1);
        if (acknowledged) return 'acknowledged' as const;
        // Unacknowledged only: an acknowledgment recorded after the check above is never deleted, and the RESTRICT
        // foreign key then blocks the agreement delete (mapped to 409 below).
        await tx.delete(disclosureAcknowledgments).where(and(eq(disclosureAcknowledgments.agreementId, id), eq(disclosureAcknowledgments.acknowledged, false)));
        const deleted = await tx.delete(clientAgreements).where(eq(clientAgreements.id, id)).returning({ id: clientAgreements.id, clientId: clientAgreements.clientId });
        if (deleted.length === 0) return 'missing' as const;
        await recordAdminActivity(tx, {
          actorUserId: adminUser.id,
          action: 'client_agreement.deleted',
          subjectType: 'client_agreement',
          subjectId: id,
          metadata: { clientId: deleted[0].clientId },
        });
        return 'deleted' as const;
      });
      if (outcome === 'missing') {
        return NextResponse.json({ error: 'Agreement not found' }, { status: 404 });
      }
      if (outcome === 'protected') {
        return NextResponse.json({ error: 'Signed or cancelled agreements are CROA records and cannot be deleted' }, { status: 409 });
      }
      if (outcome === 'acknowledged') {
        return NextResponse.json({ error: 'This agreement has acknowledged CROA disclosures, which are records and cannot be deleted' }, { status: 409 });
      }
      return NextResponse.json({ message: 'Agreement deleted successfully' });
    }
  } catch (error) {
    if (isForeignKeyViolation(error)) {
      return NextResponse.json({ error: 'This agreement has acknowledged CROA disclosures, which are records and cannot be deleted' }, { status: 409 });
    }
    logServerEvent({ level: 'error', event: 'server.app.api.admin.agreements.id.error', error: error });
    return NextResponse.json({ error: 'Failed to delete agreement' }, { status: 500 });
  }
}
