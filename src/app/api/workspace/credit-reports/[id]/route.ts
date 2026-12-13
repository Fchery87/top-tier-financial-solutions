import { NextRequest, NextResponse } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { db } from '@/db/client';
import { creditReports, creditAccounts, negativeItems } from '@/db/schema';
import { eq } from 'drizzle-orm';
import { deleteFromR2 } from '@/lib/r2-storage';
import { logServerEvent } from '@/lib/server-logger';
import { recordAdminActivity } from '@/lib/admin-activity';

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
    // Get the report to find file URL and client ID
    const [report] = await db
      .select()
      .from(creditReports)
      .where(eq(creditReports.id, id))
      .limit(1);

    if (!report) {
      return NextResponse.json({ error: 'Credit report not found' }, { status: 404 });
    }

    // Delete associated data in order (due to foreign key constraints), then the report, and audit it, all in
    // one transaction: no unaudited deletion and no audit row for a rolled-back one.
    await db.transaction(async (tx) => {
      await tx.delete(negativeItems).where(eq(negativeItems.creditReportId, id));
      await tx.delete(creditAccounts).where(eq(creditAccounts.creditReportId, id));
      await tx.delete(creditReports).where(eq(creditReports.id, id));
      await recordAdminActivity(tx, {
        actorUserId: adminUser.id,
        action: 'credit_report.deleted',
        subjectType: 'credit_report',
        subjectId: id,
        metadata: { clientId: report.clientId },
      });
    });

    // The stored file goes only after the rows are gone; a failed R2 delete leaves an orphan, never a dangling row.
    try {
      await deleteFromR2(report.fileUrl);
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
