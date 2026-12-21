import { NextRequest, NextResponse } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { db } from '@/db/client';
import { consumerProfiles, creditReports, creditAccounts, deletionCharges, disputes, fcraComplianceItems, negativeItems, serviceEngagements } from '@/db/schema';
import { asc, eq, inArray, or } from 'drizzle-orm';
import { deleteFromR2 } from '@/lib/r2-storage';
import { logServerEvent } from '@/lib/server-logger';
import { recordAdminActivity } from '@/lib/admin-activity';
import { isParseLockFresh } from '@/lib/credit-report-claim';
import { setAnnualDisclosure } from '@/lib/credit-reports/annual-disclosure-store';
import { z } from 'zod';

const patchSchema = z.object({ client_id: z.string().min(1), is_annual_disclosure: z.boolean() });

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const adminUser = await requireCapability('disputes:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  }

  const { id } = await params;
  const body = patchSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) {
    return NextResponse.json({ error: 'client_id and is_annual_disclosure are required' }, { status: 400 });
  }

  try {
    const found = await setAnnualDisclosure({
      reportId: id,
      clientId: body.data.client_id,
      isAnnualDisclosure: body.data.is_annual_disclosure,
      actorUserId: adminUser.id,
    });
    if (!found) return NextResponse.json({ error: 'Credit report not found' }, { status: 404 });
    return NextResponse.json({ id, is_annual_disclosure: body.data.is_annual_disclosure });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.credit.reports.id.patch.error', error });
    return NextResponse.json({ error: 'Failed to update credit report' }, { status: 500 });
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const adminUser = await requireCapability('disputes:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  const { id } = await params;

  try {
    // Lock the report, check what cites it, then delete it and its children and audit it, all in one
    // transaction: no unaudited deletion, no audit row for a rolled-back one, and no billing record
    // can start citing the report between the check and the delete (a charge's foreign key to the
    // report waits on this row lock).
    const outcome = await db.transaction(async (tx) => {
      const [report] = await tx
        .select()
        .from(creditReports)
        .where(eq(creditReports.id, id))
        .for('update')
        .limit(1);
      if (!report) return { kind: 'not_found' } as const;
      // A pipeline is still writing this report's rows (parse_started_at is its lock); deleting now would race it.
      if (isParseLockFresh(report.parseStartedAt, new Date())) return { kind: 'processing' } as const;

      // Billing proof: a charge in any status, or an engagement's results verification, still points at this report.
      const [charge] = await tx
        .select({ id: deletionCharges.id })
        .from(deletionCharges)
        .where(or(
          eq(deletionCharges.proofReportId, id),
          eq(deletionCharges.baselineReportId, id),
          eq(deletionCharges.reinsertionReportId, id),
        ))
        .limit(1);
      const [engagement] = charge
        ? []
        : await tx
          .select({ id: serviceEngagements.id })
          .from(serviceEngagements)
          .where(eq(serviceEngagements.resultsVerificationReportId, id))
          .limit(1);
      if (charge || engagement) return { kind: 'referenced' } as const;

      // Lock this report's negative items before looking for disputes: a dispute insert that references one waits for
      // this transaction and then fails its foreign key, instead of being silently nulled by the delete below.
      await tx
        .select({ id: negativeItems.id })
        .from(negativeItems)
        .where(eq(negativeItems.creditReportId, id))
        .orderBy(asc(negativeItems.id))
        .for('update');

      // A dispute cites a negative item of this report: deleting the items would break its letters and history.
      const [dispute] = await tx
        .select({ id: disputes.id })
        .from(disputes)
        .where(inArray(
          disputes.negativeItemId,
          tx.select({ id: negativeItems.id }).from(negativeItems).where(eq(negativeItems.creditReportId, id)),
        ))
        .limit(1);
      if (dispute) return { kind: 'has_disputes' } as const;

      // Compliance items go before their negative items: the foreign key only nulls on delete, which would orphan them.
      await tx.delete(fcraComplianceItems).where(
        inArray(
          fcraComplianceItems.negativeItemId,
          tx.select({ id: negativeItems.id }).from(negativeItems).where(eq(negativeItems.creditReportId, id)),
        ),
      );
      await tx.delete(negativeItems).where(eq(negativeItems.creditReportId, id));
      await tx.delete(creditAccounts).where(eq(creditAccounts.creditReportId, id));
      // Profile rows would otherwise outlive the report with their report link nulled.
      await tx.delete(consumerProfiles).where(eq(consumerProfiles.creditReportId, id));
      await tx.delete(creditReports).where(eq(creditReports.id, id));
      await recordAdminActivity(tx, {
        actorUserId: adminUser.id,
        action: 'credit_report.deleted',
        subjectType: 'credit_report',
        subjectId: id,
        metadata: { clientId: report.clientId },
      });
      return { kind: 'deleted', fileUrl: report.fileUrl } as const;
    });

    if (outcome.kind === 'not_found') {
      return NextResponse.json({ error: 'Credit report not found' }, { status: 404 });
    }
    if (outcome.kind === 'processing') {
      return NextResponse.json(
        { code: 'REPORT_PROCESSING', error: 'This report is being processed. Try again in a moment.' },
        { status: 409 },
      );
    }
    if (outcome.kind === 'has_disputes') {
      return NextResponse.json(
        { code: 'REPORT_HAS_DISPUTES', error: 'A dispute cites an item on this report, so it cannot be deleted.' },
        { status: 409 },
      );
    }
    if (outcome.kind === 'referenced') {
      return NextResponse.json(
        { code: 'REPORT_REFERENCED', error: 'This report backs a billing record or results verification and cannot be deleted.' },
        { status: 409 },
      );
    }

    // The stored file goes only after the rows are gone; a failed R2 delete leaves an orphan, never a dangling row.
    try {
      await deleteFromR2(outcome.fileUrl);
    } catch (r2Error) {
      logServerEvent({ level: 'error', event: 'server.app.api.admin.credit.reports.id.error', error: r2Error });
    }

    return NextResponse.json({ success: true, message: 'Credit report deleted successfully' });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.credit.reports.id.error', error: error });
    return NextResponse.json(
      { error: 'Failed to delete credit report' },
      { status: 500 }
    );
  }
}
