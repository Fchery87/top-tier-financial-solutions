import { isBureauDispute } from '@/lib/dispute-policy-decision';
import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import { db } from '@/db/client';
import { creditAccounts, creditReports, disputes, negativeItems } from '@/db/schema';
import { decryptCreditAccountData, accountRemarksFields, readableAccountNumber, readableCreditorName } from '@/lib/db-encryption';
import { findTimelineFindings, type TimelineDispute, type TimelineFinding } from '@/lib/item-timeline';
import { withLiveCorrections } from '@/lib/report-view/effective-items';

/** Item Timeline findings across every pull in the anchor report's Service Engagement (plus the client's legacy unstamped pulls). */
export async function loadTimelineFindings(clientId: string, anchorReportId: string, reader: Pick<typeof db, 'select'> = db): Promise<TimelineFinding[]> {
  const [anchor] = await reader
    .select({ serviceEngagementId: creditReports.serviceEngagementId })
    .from(creditReports)
    .where(and(eq(creditReports.id, anchorReportId), eq(creditReports.clientId, clientId)))
    .limit(1);
  if (!anchor) return [];

  const reports = await reader
    .select({ id: creditReports.id, bureau: creditReports.bureau, reportDate: creditReports.reportDate, createdAt: creditReports.createdAt })
    .from(creditReports)
    .where(and(
      eq(creditReports.clientId, clientId),
      eq(creditReports.parseStatus, 'completed'),
      // Import now stamps new reports with the client's active engagement, but history from before that is unstamped.
      // A stamped anchor therefore also compares against the client's legacy (null-engagement) reports, or a new
      // pull would be cut off from every earlier one. An unstamped anchor stays with unstamped reports only.
      anchor.serviceEngagementId
        ? or(eq(creditReports.serviceEngagementId, anchor.serviceEngagementId), isNull(creditReports.serviceEngagementId))
        : isNull(creditReports.serviceEngagementId),
    ));
  if (reports.length < 2) return [];

  // Effective values: staff corrections apply to letter findings.
  const rows = await withLiveCorrections('credit_account', (await reader
    .select()
    .from(creditAccounts)
    .where(and(eq(creditAccounts.clientId, clientId), inArray(creditAccounts.creditReportId, reports.map(report => report.id)))))
    .map(row => ({
      ...row,
      creditorName: String(decryptCreditAccountData({ creditorName: row.creditorName }).creditorName),
      originalCreditor: readableCreditorName(row.originalCreditor),
      ...(row.accountNumber !== undefined ? { accountNumber: readableAccountNumber(row.accountNumber) } : {}),
      ...(row.remarks !== undefined ? accountRemarksFields(row.remarks) : {}),
    })), reader);

  const disputeRows = await reader
    .select({
      id: disputes.id,
      negativeItemId: disputes.negativeItemId,
      priorDisputeId: disputes.priorDisputeId,
      bureau: disputes.bureau,
      outcome: disputes.outcome,
      responseReceivedAt: disputes.responseReceivedAt,
      escalationPath: disputes.escalationPath,
      disputeType: disputes.disputeType,
      methodology: disputes.methodology,
      policyDecision: disputes.policyDecision,
      creditAccountId: negativeItems.creditAccountId,
    })
    .from(disputes)
    .innerJoin(negativeItems, eq(disputes.negativeItemId, negativeItems.id))
    .where(and(eq(disputes.clientId, clientId), or(eq(disputes.outcome, 'verified'), isNull(disputes.outcome))));

  const continued = new Set(disputeRows.map(row => row.priorDisputeId).filter((id): id is string => !!id));
  const timelineDisputes: TimelineDispute[] = disputeRows
    // An answer to a company letter or CFPB complaint is not the bureau's: it must not read as "the bureau verified this".
    .filter(row => row.creditAccountId && isBureauDispute(row))
    .map(row => ({
      creditAccountId: row.creditAccountId as string,
      bureau: row.bureau,
      outcome: row.outcome,
      responseReceivedAt: row.responseReceivedAt,
      stillDisputed: continued.has(row.id),
    }));

  return findTimelineFindings({
    pulls: reports.map(report => ({ id: report.id, bureau: report.bureau, pulledAt: (report.reportDate ?? report.createdAt) as Date })).filter(pull => pull.pulledAt),
    rows,
    disputes: timelineDisputes,
  });
}
