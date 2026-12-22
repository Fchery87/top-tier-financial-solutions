import { and, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { creditReports } from '@/db/schema';
import { recordAdminActivity } from '@/lib/admin-activity';
import { extendDisputesForAnnualReport } from '@/lib/disputes/annual-disclosure';

/**
 * Staff correction of whether a report is a free annual disclosure (45-day reinvestigation clock). Setting it on also
 * extends the open disputes on the report in the same transaction, including when it was already on, which repairs a
 * report flagged earlier; setting it off changes no dispute date. Returns false when the client has no such report.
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
    const changed = report.isAnnualDisclosure !== input.isAnnualDisclosure;
    if (changed) {
      await tx.update(creditReports).set({ isAnnualDisclosure: input.isAnnualDisclosure }).where(eq(creditReports.id, input.reportId));
    }
    const extendedDisputes = input.isAnnualDisclosure
      ? await extendDisputesForAnnualReport(tx, input.clientId, input.reportId)
      : 0;
    if (!changed && extendedDisputes === 0) return true;
    await recordAdminActivity(tx, {
      actorUserId: input.actorUserId,
      action: 'credit_report.annual_disclosure_changed',
      subjectType: 'credit_report',
      subjectId: input.reportId,
      metadata: { clientId: input.clientId, from: report.isAnnualDisclosure, to: input.isAnnualDisclosure, extendedDisputes },
    });
    return true;
  });
}
