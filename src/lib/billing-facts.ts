import { and, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import {
  deletionCharges,
  invoiceLineItems,
  serviceEngagements,
  servicesRenderedEvents,
} from '@/db/schema';
import { getBlockingComplianceGateChecks, type ComplianceGateCheckRecord } from '@/lib/compliance-gate';
import { syncComplianceGate } from '@/lib/compliance-gate-sync';
import type { PayableFacts } from '@/lib/billing-readiness';

/** The services-rendered event that makes an engagement billable. Audits bill on delivery; restoration on the first dispute package. */
export function qualifyingEventFor(serviceType: 'credit_audit' | 'credit_restoration') {
  return serviceType === 'credit_audit' ? 'credit_audit_delivered' as const : 'first_dispute_package_submitted' as const;
}

const engagementFactColumns = {
  status: serviceEngagements.status,
  closureReason: serviceEngagements.closureReason,
  salesChannel: serviceEngagements.salesChannel,
  servicePeriodEndsAt: serviceEngagements.servicePeriodEndsAt,
  resultsAchievedAt: serviceEngagements.resultsAchievedAt,
  resultsVerificationReportDate: serviceEngagements.resultsVerificationReportDate,
  resultsVerifiedAt: serviceEngagements.resultsVerifiedAt,
};

/**
 * Lock order, to keep billing and a client cancellation deadlock-free: an invoice row is locked first (billing), then
 * the engagement row shared (`FOR SHARE`, here). `cancelAgreementByClient` locks the agreement row, then the engagement
 * row (`FOR NO KEY UPDATE`, which conflicts with a shared lock) and never an invoice, so no wait cycle can form: the
 * cancel either commits before the engagement lock is granted here, and the fresh row read after the lock shows the
 * engagement closed, or it waits until this transaction (issue, collect, record payment, create) has committed.
 *
 * Billing transactions call this once they hold their own locks, then re-decide payability with the returned facts in
 * place of the ones read before the transaction. Null when the engagement does not exist.
 */
export async function lockEngagementBillingFacts(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  engagementId: string,
): Promise<PayableFacts['engagement'] | null> {
  const [engagement] = await tx
    .select(engagementFactColumns)
    .from(serviceEngagements)
    .where(eq(serviceEngagements.id, engagementId))
    .limit(1)
    .for('share');
  return engagement ?? null;
}

export type LoadedPayableFacts = {
  clientId: string;
  gateRecords: ComplianceGateCheckRecord[];
  facts: PayableFacts;
};

/** Syncs the gate, then gathers every fact decideInvoicePayable reads. Null when the engagement does not exist. */
export async function loadPayableFacts(engagementId: string, now: Date, invoiceId?: string): Promise<LoadedPayableFacts | null> {
  const gateRecords = await syncComplianceGate(engagementId, now);
  if (!gateRecords) return null;

  const [engagement] = await db
    .select({ clientId: serviceEngagements.clientId, serviceType: serviceEngagements.serviceType, ...engagementFactColumns })
    .from(serviceEngagements)
    .where(eq(serviceEngagements.id, engagementId))
    .limit(1);

  if (!engagement) return null;

  const [event] = await db
    .select({ id: servicesRenderedEvents.id })
    .from(servicesRenderedEvents)
    .where(and(
      eq(servicesRenderedEvents.serviceEngagementId, engagementId),
      eq(servicesRenderedEvents.eventType, qualifyingEventFor(engagement.serviceType)),
    ))
    .limit(1);

  const { clientId, serviceType, ...engagementFacts } = engagement;

  const invoiceLines = invoiceId
    ? await db
      .select({
        lineId: invoiceLineItems.id,
        kind: invoiceLineItems.kind,
        chargeStatus: deletionCharges.status,
        chargeInvoiceLineItemId: deletionCharges.invoiceLineItemId,
        chargeEngagementId: deletionCharges.serviceEngagementId,
      })
      .from(invoiceLineItems)
      .leftJoin(deletionCharges, eq(invoiceLineItems.deletionChargeId, deletionCharges.id))
      .where(eq(invoiceLineItems.invoiceId, invoiceId))
    : null;

  return {
    clientId,
    gateRecords,
    facts: {
      blockingGateChecks: getBlockingComplianceGateChecks(gateRecords),
      hasServicesRenderedEvent: Boolean(event),
      invoiceLines,
      serviceType,
      engagementId,
      engagement: engagementFacts,
      now,
    },
  };
}
