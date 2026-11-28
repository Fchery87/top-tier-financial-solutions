import { NextRequest, NextResponse } from 'next/server';
import { and, desc, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { auditReports, serviceEngagements } from '@/db/schema';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';

type RouteContext = { params: Promise<{ id: string }> };

const iso = (value: Date | null) => (value ? value.toISOString() : null);

/** Saved audit reports for a client with their release state, plus the client's Credit Audit engagements. */
export async function GET(_request: NextRequest, context: RouteContext) {
  const user = await requireCapability('clients:read');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));

  const { id: clientId } = await context.params;
  const reports = await db
    .select({
      id: auditReports.id,
      generatedAt: auditReports.generatedAt,
      releaseStatus: auditReports.releaseStatus,
      releasedAt: auditReports.releasedAt,
      serviceEngagementId: auditReports.serviceEngagementId,
      negativeItemsCount: auditReports.negativeItemsCount,
    })
    .from(auditReports)
    .where(eq(auditReports.clientId, clientId))
    .orderBy(desc(auditReports.generatedAt));

  const engagements = await db
    .select({ id: serviceEngagements.id, openedAt: serviceEngagements.openedAt, status: serviceEngagements.status })
    .from(serviceEngagements)
    .where(and(eq(serviceEngagements.clientId, clientId), eq(serviceEngagements.serviceType, 'credit_audit')))
    .orderBy(desc(serviceEngagements.openedAt));

  return NextResponse.json({
    reports: reports.map((report) => ({
      id: report.id,
      generated_at: iso(report.generatedAt),
      release_status: report.releaseStatus,
      released_at: iso(report.releasedAt),
      service_engagement_id: report.serviceEngagementId,
      negative_items_count: report.negativeItemsCount,
    })),
    credit_audit_engagements: engagements.map((engagement) => ({
      id: engagement.id,
      opened_at: iso(engagement.openedAt),
      status: engagement.status,
    })),
  });
}
