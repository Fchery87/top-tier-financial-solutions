import { randomUUID } from 'crypto';
import { and, desc, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { auditReports, paymentAuditLog, serviceEngagements, servicesRenderedEvents } from '@/db/schema';
import { qualifyingEventFor } from '@/lib/billing-facts';

/** Clients may only ever see audit reports that staff have released. */
export function releasedAuditReportCondition(clientId: string) {
  return and(eq(auditReports.clientId, clientId), eq(auditReports.releaseStatus, 'released'))!;
}

/**
 * Client-facing score reads may only use data recorded at or before the client's latest release.
 * Returns null when nothing is released, in which case clients get no scores at all.
 */
export async function releasedScoreCutoff(clientId: string): Promise<Date | null> {
  const [latest] = await db
    .select({ releasedAt: auditReports.releasedAt })
    .from(auditReports)
    .where(releasedAuditReportCondition(clientId))
    .orderBy(desc(auditReports.releasedAt))
    .limit(1);
  return latest?.releasedAt ?? null;
}

export type ReleaseAuditReportResult =
  | { result: 'released'; servicesRenderedEventId: string | null }
  | { result: 'rejected'; status: 404 | 409; code: 'NOT_FOUND' | 'ALREADY_RELEASED'; error: string };

const alreadyReleased = {
  result: 'rejected' as const,
  status: 409 as const,
  code: 'ALREADY_RELEASED' as const,
  error: 'This audit report is already released',
};

/**
 * Staff release a draft audit report to the client. Releasing records the Credit Audit
 * Engagement's delivery event, which is what makes the audit fee billable.
 */
export async function releaseAuditReport(input: {
  reportId: string;
  actorUserId: string;
  ipAddress: string | null;
  now: Date;
}): Promise<ReleaseAuditReportResult> {
  return db.transaction(async (tx) => {
    const [report] = await tx.select().from(auditReports).where(eq(auditReports.id, input.reportId)).limit(1).for('update');
    if (!report) return { result: 'rejected' as const, status: 404 as const, code: 'NOT_FOUND' as const, error: 'Audit report not found' };
    if (report.releaseStatus === 'released') return alreadyReleased;

    const updated = await tx
      .update(auditReports)
      .set({ releaseStatus: 'released', releasedAt: input.now, releasedById: input.actorUserId })
      .where(and(eq(auditReports.id, report.id), eq(auditReports.releaseStatus, 'draft')))
      .returning({ id: auditReports.id });
    if (updated.length === 0) return alreadyReleased;

    let servicesRenderedEventId: string | null = null;
    if (report.serviceEngagementId) {
      // Lock the engagement after the report so concurrent releases serialize into one delivery event.
      const [engagement] = await tx
        .select({ serviceType: serviceEngagements.serviceType, clientId: serviceEngagements.clientId })
        .from(serviceEngagements)
        .where(eq(serviceEngagements.id, report.serviceEngagementId))
        .limit(1)
        .for('update');
      if (engagement?.serviceType === 'credit_audit' && engagement.clientId === report.clientId) {
        const eventType = qualifyingEventFor('credit_audit');
        const [existing] = await tx
          .select({ id: servicesRenderedEvents.id })
          .from(servicesRenderedEvents)
          .where(and(eq(servicesRenderedEvents.serviceEngagementId, report.serviceEngagementId), eq(servicesRenderedEvents.eventType, eventType)))
          .limit(1);
        if (existing) {
          servicesRenderedEventId = existing.id;
        } else {
          servicesRenderedEventId = randomUUID();
          await tx.insert(servicesRenderedEvents).values({
            id: servicesRenderedEventId,
            clientId: report.clientId,
            serviceEngagementId: report.serviceEngagementId,
            eventType,
            occurredAt: input.now,
            recordedById: input.actorUserId,
            notes: `Audit report ${report.id} released to client`,
            createdAt: input.now,
          });
        }
      }
    }

    await tx.insert(paymentAuditLog).values({
      id: randomUUID(),
      clientId: report.clientId,
      action: 'audit_report_released',
      details: JSON.stringify({ audit_report_id: report.id, services_rendered_event_id: servicesRenderedEventId }),
      performedById: input.actorUserId,
      ipAddress: input.ipAddress,
      createdAt: input.now,
    });

    return { result: 'released' as const, servicesRenderedEventId };
  });
}
