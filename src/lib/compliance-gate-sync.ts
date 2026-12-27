import { randomUUID } from 'crypto';
import { and, asc, eq, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import {
  clientAgreements,
  clientFeeTerms,
  clients,
  complianceGateChecks,
  disclosureAcknowledgments,
  invoicePayments,
  serviceEngagements,
  servicesRenderedEvents,
} from '@/db/schema';
import {
  deriveComplianceGateChecks,
  isInCancellationWindow,
  type AttestedComplianceGateCheckKey,
  type ComplianceGateCheckRecord,
  type ComplianceGateFacts,
} from '@/lib/compliance-gate';
import { buildDocumentChecklist } from '@/lib/document-checklist';
import { listChecklistDocuments } from '@/lib/client-documents/store';
import { resolveLegacyAgreementFallback } from '@/lib/client-agreements/legacy-agreement';
import { readAgreementContent, readAgreementField } from '@/lib/db-encryption';
import { logServerEvent } from '@/lib/server-logger';
import { recordAdminActivity } from '@/lib/admin-activity';

export type GateExecutor = Pick<typeof db, 'select' | 'insert'>;

export async function loadComplianceGateFacts(engagementId: string, executor: GateExecutor = db): Promise<ComplianceGateFacts | null> {
  const [engagement] = await executor
    .select({ clientId: serviceEngagements.clientId, clientUserId: clients.userId, createdAt: serviceEngagements.createdAt })
    .from(serviceEngagements)
    .innerJoin(clients, eq(serviceEngagements.clientId, clients.id))
    .where(eq(serviceEngagements.id, engagementId))
    .limit(1);

  if (!engagement) return null;

  // The engagement's OWN agreement: the newest signed one among all of this engagement's fee-terms rows (a revision
  // that superseded the signed terms leaves the signed agreement standing). Never the client's newest signed
  // agreement, which may belong to another engagement. A cancelled or expired agreement is never signed, so it
  // fails every agreement check. The legacy fallback (resolveLegacyAgreementFallback) applies only to a sole active
  // engagement with no fee terms row at all, for a legacy agreement signed on or after the engagement was created.
  const [linkedAgreement] = await executor
    .select({
      id: clientAgreements.id,
      signedAt: clientAgreements.signedAt,
      cancellationDeadline: clientAgreements.cancellationDeadline,
      cancelledAt: clientAgreements.cancelledAt,
      content: clientAgreements.content,
      signatureData: clientAgreements.signatureData,
      feeTermsSnapshot: clientAgreements.feeTermsSnapshot,
    })
    .from(clientFeeTerms)
    .innerJoin(clientAgreements, eq(clientFeeTerms.clientAgreementId, clientAgreements.id))
    .where(and(
      eq(clientFeeTerms.serviceEngagementId, engagementId),
      eq(clientAgreements.clientId, engagement.clientId),
      eq(clientAgreements.status, 'signed'),
    ))
    .orderBy(sql`${clientAgreements.signedAt} desc nulls last`)
    .limit(1);

  let agreement: typeof linkedAgreement | null = linkedAgreement ?? null;
  let legacyFallbackBlocked: ComplianceGateFacts['legacyFallbackBlocked'];
  if (!agreement) {
      const fallback = await resolveLegacyAgreementFallback(executor, {
      clientId: engagement.clientId,
      engagementId,
      engagementCreatedAt: engagement.createdAt,
    });
    agreement = fallback.agreement;
    legacyFallbackBlocked = fallback.blocked;
  }

  const disclosures = agreement
      ? await executor
      .select({ acknowledged: disclosureAcknowledgments.acknowledged })
      .from(disclosureAcknowledgments)
      .where(eq(disclosureAcknowledgments.agreementId, agreement.id))
    : [];

  // Only accepted documents count; legacy portal uploads were copied in as accepted (migration 0059).
  const documents = await listChecklistDocuments(engagement.clientId, executor);

  const [firstEvent] = await executor
    .select({ occurredAt: servicesRenderedEvents.occurredAt })
    .from(servicesRenderedEvents)
    .where(eq(servicesRenderedEvents.serviceEngagementId, engagementId))
    .orderBy(asc(servicesRenderedEvents.occurredAt))
    .limit(1);

  const payments = await executor
    .select({ receivedAt: invoicePayments.receivedAt })
    .from(invoicePayments)
    .where(and(eq(invoicePayments.clientId, engagement.clientId), eq(invoicePayments.kind, 'payment')));

  let decryptedAgreement: ComplianceGateFacts['signedAgreement'] = null;
  if (agreement) {
    const contentUnreadable = typeof agreement.content === 'string' && agreement.content.length > 0
      ? readAgreementContent(agreement.content).unreadable
      : false;
    const signatureRead = readAgreementField(agreement.signatureData);
    const feeTermsRead = readAgreementField(agreement.feeTermsSnapshot);
    const unreadable = contentUnreadable || signatureRead.unreadable || feeTermsRead.unreadable;
    if (unreadable) {
      logServerEvent({
        level: 'error',
        event: 'compliance_gate.agreement_unreadable',
        resourceType: 'client_agreement',
        resourceId: agreement.id,
      });
    }
    decryptedAgreement = {
      signedAt: agreement.signedAt,
      cancellationDeadline: agreement.cancellationDeadline,
      cancelledAt: agreement.cancelledAt,
      feeTermsSnapshot: unreadable ? null : feeTermsRead.value,
      ...(unreadable ? { unreadable: true } : {}),
      disclosures: disclosures.map((row) => ({ acknowledged: row.acknowledged === true })),
    };
  }

  return {
    clientUserId: engagement.clientUserId,
    signedAgreement: decryptedAgreement,
    ...(legacyFallbackBlocked ? { legacyFallbackBlocked } : {}),
    documentChecklist: buildDocumentChecklist(documents),
    firstServicesRenderedAt: firstEvent?.occurredAt ?? null,
    paymentReceivedAts: payments.map((row) => row.receivedAt),
  };
}

async function readGateRecords(engagementId: string, executor: GateExecutor = db): Promise<ComplianceGateCheckRecord[]> {
  return executor
    .select({
      checkKey: complianceGateChecks.checkKey,
      passed: complianceGateChecks.passed,
      checkedAt: complianceGateChecks.checkedAt,
      notes: complianceGateChecks.notes,
    })
    .from(complianceGateChecks)
    .where(eq(complianceGateChecks.engagementId, engagementId));
}

/**
 * Recomputes the derived gate rows from current records, then returns every gate row
 * (derived and attested) for the engagement. Returns null when the engagement does not exist.
 * Every gate read goes through this so no caller can see a stale derived row.
 */
export async function syncComplianceGate(
  engagementId: string,
  now: Date = new Date(),
): Promise<ComplianceGateCheckRecord[] | null> {
  return (await syncComplianceGateStatus(engagementId, now))?.records ?? null;
}

/** The synced gate rows plus whether the engagement is still inside its Cancellation Window (for dispute submission). */
export async function syncComplianceGateStatus(
  engagementId: string,
  now: Date = new Date(),
  executor: GateExecutor = db,
): Promise<{ records: ComplianceGateCheckRecord[]; inCancellationWindow: boolean } | null> {
  const facts = await loadComplianceGateFacts(engagementId, executor);
  if (!facts) return null;

  const derived = deriveComplianceGateChecks(facts, now);

  await executor
    .insert(complianceGateChecks)
    .values(derived.map((record) => ({
      id: randomUUID(),
      engagementId,
      checkKey: record.checkKey,
      passed: record.passed,
      checkedAt: record.checkedAt,
      notes: record.notes,
      createdAt: now,
      updatedAt: now,
    })))
    .onConflictDoUpdate({
      target: [complianceGateChecks.engagementId, complianceGateChecks.checkKey],
      set: {
        passed: sql`excluded.passed`,
        notes: sql`excluded.notes`,
        // checked_at records when the result last changed, so a no-op resync keeps the original time.
        checkedAt: sql`CASE WHEN ${complianceGateChecks.passed} IS DISTINCT FROM excluded.passed THEN excluded.checked_at ELSE ${complianceGateChecks.checkedAt} END`,
        updatedAt: now,
      },
    });

  return { records: await readGateRecords(engagementId, executor), inCancellationWindow: isInCancellationWindow(facts, now) };
}

export async function attestComplianceGateCheck(input: {
  engagementId: string;
  checkKey: AttestedComplianceGateCheckKey;
  passed: boolean;
  notes: string;
  actorUserId: string;
  now: Date;
}): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .insert(complianceGateChecks)
      .values({
        id: randomUUID(),
        engagementId: input.engagementId,
        checkKey: input.checkKey,
        passed: input.passed,
        checkedAt: input.now,
        notes: input.notes,
        createdAt: input.now,
        updatedAt: input.now,
      })
      .onConflictDoUpdate({
        target: [complianceGateChecks.engagementId, complianceGateChecks.checkKey],
        set: { passed: input.passed, checkedAt: input.now, notes: input.notes, updatedAt: input.now },
      });

    await recordAdminActivity(tx, {
      actorUserId: input.actorUserId,
      action: 'compliance_gate.attest',
      subjectType: 'service_engagement',
      subjectId: input.engagementId,
      metadata: { check_key: input.checkKey, passed: input.passed },
    });
  });
}
