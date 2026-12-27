import { randomUUID } from 'crypto';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { db } from '@/db/client';
import { clientAgreements, clientFeeTerms, serviceEngagements, tasks } from '@/db/schema';
import { recordAdminActivity } from '@/lib/admin-activity';
import { CLIENT_CANCELLATION_CLOSURE_REASON } from '@/lib/billing-readiness';
import { encryptOptionalText } from '@/lib/db-encryption';
import { legacyAgreementCoversEngagement, soleActiveEngagementId } from './legacy-agreement';
import { decideClientCancellation, type ClientCancellationRefusal } from './cancellation-window';

export { CLIENT_CANCELLATION_CLOSURE_REASON };

export type ClientCancellationResult =
  | { result: 'cancelled'; cancelledAt: Date; closedEngagementIds: string[] }
  | { result: 'not_found' }
  | { result: 'refused'; reason: ClientCancellationRefusal };

/**
 * The client cancels their own signed agreement inside the CROA Cancellation Window. In one transaction: the
 * agreement row is locked and re-checked, marked cancelled, the engagement(s) it covers are closed with
 * `closure_reason = 'cancelled_by_client'`, the cancellation is written to the activity log, and an urgent internal
 * task tells staff. Cancelling also takes the client's signed agreement away, so the Compliance Gate fails
 * (`service_agreement_signed`) and no dispute submission, Services Rendered event, payable invoice or charge can
 * follow for that engagement; a closed engagement without Services Rendered is additionally blocked by
 * `engagement_closed_without_service` (ADR 0002). The agreement lookup is scoped to `clientId`, which the caller
 * resolves from the portal session, so another client's agreement reads as not found.
 */
export async function cancelAgreementByClient(input: {
  clientId: string;
  agreementId: string;
  actorUserId: string;
  now: Date;
}): Promise<ClientCancellationResult> {
  return db.transaction(async (tx) => {
    const [agreement] = await tx
      .select({ id: clientAgreements.id, status: clientAgreements.status, signedAt: clientAgreements.signedAt, cancellationDeadline: clientAgreements.cancellationDeadline })
      .from(clientAgreements)
      .where(and(eq(clientAgreements.id, input.agreementId), eq(clientAgreements.clientId, input.clientId)))
      .limit(1)
      .for('update');
    if (!agreement) return { result: 'not_found' as const };

    const decision = decideClientCancellation(agreement, input.now);
    if (!decision.allowed) return { result: 'refused' as const, reason: decision.reason };

    await tx
      .update(clientAgreements)
      .set({
        status: 'cancelled',
        cancelledAt: input.now,
        cancellationReason: encryptOptionalText('Cancelled by the client within the CROA Cancellation Window'),
        updatedAt: input.now,
      })
      .where(eq(clientAgreements.id, agreement.id));

    // The engagement an agreement covers is the one its fee terms were locked for at signing. A legacy agreement
    // with no linked terms covers the client's only active engagement; with several, none is guessed and staff
    // close the right one from the task below.
    const linked = await tx
      .select({ engagementId: clientFeeTerms.serviceEngagementId })
      .from(clientFeeTerms)
      .where(and(eq(clientFeeTerms.clientAgreementId, agreement.id), eq(clientFeeTerms.clientId, input.clientId)));
    let engagementIds = [...new Set(linked.map((row) => row.engagementId))];
    if (engagementIds.length === 0) {
      const soleActive = await soleActiveEngagementId(tx, input.clientId);
      // Same rule as the Compliance Gate: only an engagement with no fee terms that this agreement postdates.
      if (soleActive && (await legacyAgreementCoversEngagement(tx, soleActive, agreement.signedAt))) {
        engagementIds = [soleActive];
      }
    }

    // Lock order, shared with billing (see lockEngagementBillingFacts): agreement row, then the engagement rows in id
    // order (`FOR NO KEY UPDATE`), and never an invoice row. An issue, collection, manual payment or invoice creation
    // that already holds the engagement shared makes this wait until it commits (the invoice then exists but stays
    // unpayable, because the gate and the closure reason are re-read at its next step); one that arrives after this
    // commits sees the engagement closed `cancelled_by_client` under its own lock and refuses.
    if (engagementIds.length > 0) {
      await tx
        .select({ id: serviceEngagements.id })
        .from(serviceEngagements)
        .where(and(inArray(serviceEngagements.id, engagementIds), eq(serviceEngagements.clientId, input.clientId)))
        .orderBy(asc(serviceEngagements.id))
        .for('no key update');
    }

    const closed = engagementIds.length
      ? await tx
          .update(serviceEngagements)
          .set({
            status: 'closed',
            lifecycleStage: 'closed',
            closedAt: input.now,
            closureReason: CLIENT_CANCELLATION_CLOSURE_REASON,
            updatedAt: input.now,
          })
          .where(and(
            inArray(serviceEngagements.id, engagementIds),
            eq(serviceEngagements.clientId, input.clientId),
            eq(serviceEngagements.status, 'active'),
          ))
          .returning({ id: serviceEngagements.id })
      : [];
    const closedEngagementIds = closed.map((row) => row.id);

    await recordAdminActivity(tx, {
      actorUserId: input.actorUserId,
      action: 'client_agreement.cancelled_by_client',
      subjectType: 'client_agreement',
      subjectId: agreement.id,
      metadata: { clientId: input.clientId, closedEngagementIds },
    });

    await tx.insert(tasks).values({
      id: randomUUID(),
      clientId: input.clientId,
      assigneeId: null,
      createdById: null,
      title: 'Client cancelled their service agreement',
      description: closedEngagementIds.length
        ? 'The client cancelled within the CROA Cancellation Window. The engagement was closed automatically; stop all work and confirm no fee is charged.'
        : 'The client cancelled within the CROA Cancellation Window. No engagement could be matched to this agreement: close the right engagement, stop all work and confirm no fee is charged.',
      status: 'todo',
      priority: 'urgent',
      dueDate: null,
      completedAt: null,
      visibleToClient: false,
      isBlocking: false,
      createdAt: input.now,
      updatedAt: input.now,
    });

    return { result: 'cancelled' as const, cancelledAt: input.now, closedEngagementIds };
  });
}
