import { and, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { creditReports } from '@/db/schema';
import { recordAdminActivity } from '@/lib/admin-activity';

/**
 * Staff correction of whether a report is a free annual disclosure (45-day reinvestigation clock). Stored response
 * deadlines are not rewritten. Returns false when the client has no such report.
 */
export async function setAnnualDisclosure(input: {
  reportId: string;
  clientId: string;
  isAnnualDisclosure: boolean;
  actorUserId: string;
}): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [report] = await tx
      .select({ isAnnualDisclosure: creditReports.isAnnualDisclosure })
      .from(creditReports)
      .where(and(eq(creditReports.id, input.reportId), eq(creditReports.clientId, input.clientId)))
      .limit(1)
      .for('update');
    if (!report) return false;
    if (report.isAnnualDisclosure === input.isAnnualDisclosure) return true;

    await tx.update(creditReports).set({ isAnnualDisclosure: input.isAnnualDisclosure }).where(eq(creditReports.id, input.reportId));
    await recordAdminActivity(tx, {
      actorUserId: input.actorUserId,
      action: 'credit_report.annual_disclosure_changed',
      subjectType: 'credit_report',
      subjectId: input.reportId,
      metadata: { clientId: input.clientId, from: report.isAnnualDisclosure, to: input.isAnnualDisclosure },
    });
    return true;
  });
}
