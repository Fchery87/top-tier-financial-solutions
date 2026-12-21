import { and, asc, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { db } from '@/db/client';
import { creditReports, disputes } from '@/db/schema';
import { recordAdminActivity } from '@/lib/admin-activity';
import { calculateDisputeDeadlines } from '@/lib/dispute-automation';
import { resolveDisputeReports } from '@/lib/disputes/annual-disclosure';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Gives the client's sent, unanswered disputes on this report the annual-disclosure dates, so the escalation runner does
 * not treat them as overdue early. The rows are locked, and Postgres re-checks the conditions on a row it had to wait
 * for. A date is only ever moved later. Returns how many disputes changed.
 */
async function extendSentDisputes(tx: Tx, clientId: string, reportId: string): Promise<number> {
  const open = await tx
    .select()
    .from(disputes)
    .where(and(
      eq(disputes.clientId, clientId),
      isNotNull(disputes.sentAt),
      isNull(disputes.responseReceivedAt),
      isNull(disputes.outcome),
      inArray(disputes.status, ['sent', 'in_progress']),
    ))
    .orderBy(asc(disputes.id))
    .for('update');
  const reports = await resolveDisputeReports(tx, clientId, open);

  let extended = 0;
  for (const dispute of open) {
    if (!dispute.sentAt || !reports.get(dispute.id)?.some((report) => report.reportId === reportId)) continue;
    const annual = calculateDisputeDeadlines(dispute.sentAt, dispute.escalationPath, true);
    const later: { responseDeadline?: Date; escalationReadyAt?: Date } = {};
    if (!dispute.responseDeadline || dispute.responseDeadline < annual.responseDeadline) {
      later.responseDeadline = annual.responseDeadline;
    }
    // No escalation date means no automatic escalation is scheduled; none is created here.
    if (dispute.escalationReadyAt && dispute.escalationReadyAt < annual.escalationReadyAt) {
      later.escalationReadyAt = annual.escalationReadyAt;
    }
    if (!later.responseDeadline && !later.escalationReadyAt) continue;
    await tx.update(disputes).set({ ...later, updatedAt: new Date() }).where(eq(disputes.id, dispute.id));
    extended += 1;
  }
  return extended;
}

/**
 * Staff correction of whether a report is a free annual disclosure (45-day reinvestigation clock). Turning it on also
 * extends the open disputes on the report in the same transaction; turning it off changes no dispute date. Returns false
 * when the client has no such report.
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
    const extendedDisputes = input.isAnnualDisclosure ? await extendSentDisputes(tx, input.clientId, input.reportId) : 0;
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
