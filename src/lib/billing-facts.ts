import { and, desc, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import {
  clientBillingProfiles,
  deletionCharges,
  feeConfigurations,
  invoiceLineItems,
  serviceEngagements,
  servicesRenderedEvents,
} from '@/db/schema';
import { getBlockingComplianceGateChecks, type ComplianceGateCheckRecord } from '@/lib/compliance-gate';
import { syncComplianceGate } from '@/lib/compliance-gate-sync';
import type { FeeModel, PayableFacts } from '@/lib/billing-readiness';

/** The services-rendered event that makes an engagement billable. Audits bill on delivery; restoration on the first dispute package. */
export function qualifyingEventFor(serviceType: 'credit_audit' | 'credit_restoration') {
  return serviceType === 'credit_audit' ? 'credit_audit_delivered' as const : 'first_dispute_package_submitted' as const;
}

export type FeePlan = {
  billingProfileId: string;
  feeConfigId: string;
  name: string;
  feeModel: FeeModel;
  amountCents: number;
  frequency: string | null;
  setupFeeCents: number;
};

/** The client's current fee plan: the newest billing profile that points at a fee configuration. */
export async function loadFeePlan(clientId: string): Promise<FeePlan | null> {
  const [row] = await db
    .select({
      billingProfileId: clientBillingProfiles.id,
      feeConfigId: feeConfigurations.id,
      name: feeConfigurations.name,
      feeModel: feeConfigurations.feeModel,
      amountCents: feeConfigurations.amount,
      frequency: feeConfigurations.frequency,
      setupFeeCents: feeConfigurations.setupFee,
    })
    .from(clientBillingProfiles)
    .innerJoin(feeConfigurations, eq(clientBillingProfiles.feeConfigId, feeConfigurations.id))
    .where(eq(clientBillingProfiles.clientId, clientId))
    .orderBy(desc(clientBillingProfiles.createdAt))
    .limit(1);

  if (!row) return null;
  return { ...row, setupFeeCents: row.setupFeeCents ?? 0 };
}

export type LoadedPayableFacts = {
  clientId: string;
  feePlan: FeePlan | null;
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

  const feePlan = await loadFeePlan(engagement.clientId);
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
    feePlan,
    gateRecords,
    facts: {
      blockingGateChecks: getBlockingComplianceGateChecks(gateRecords),
      hasServicesRenderedEvent: Boolean(event),
      feeModel: feePlan?.feeModel ?? null,
      invoiceLines,
      serviceType,
      engagementId,
      engagement: engagementFacts,
      now,
    },
  };
}
