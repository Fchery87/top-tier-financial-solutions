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
    .select({
      clientId: serviceEngagements.clientId,
      serviceType: serviceEngagements.serviceType,
      status: serviceEngagements.status,
      closureReason: serviceEngagements.closureReason,
      salesChannel: serviceEngagements.salesChannel,
      servicePeriodEndsAt: serviceEngagements.servicePeriodEndsAt,
      resultsAchievedAt: serviceEngagements.resultsAchievedAt,
      resultsVerificationReportDate: serviceEngagements.resultsVerificationReportDate,
      resultsVerifiedAt: serviceEngagements.resultsVerifiedAt,
    })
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
