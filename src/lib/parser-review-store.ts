import { randomUUID } from 'crypto';
import { and, eq, ne } from 'drizzle-orm';
import { db } from '@/db/client';
import { creditReports, deletionCharges, paymentAuditLog } from '@/db/schema';

export type ParserReviewResult =
  | { result: 'updated'; parserReviewStatus: 'approved' | 'rejected' }
  | { result: 'rejected'; status: 404 | 409; code: 'REPORT_NOT_FOUND' | 'PARSE_NOT_COMPLETED' | 'CHARGES_CONFIRMED'; error: string };

const refuse = (status: 404 | 409, code: Extract<ParserReviewResult, { result: 'rejected' }>['code'], error: string): ParserReviewResult => ({ result: 'rejected', status, code, error });

function withReviewReason(matchSignals: string | null): string {
  let base: Record<string, unknown> = {};
  try {
    const parsed: unknown = matchSignals ? JSON.parse(matchSignals) : {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) base = parsed as Record<string, unknown>;
  } catch {
    base = {};
  }
  return JSON.stringify({ ...base, reviewReason: 'proof_report_rejected' });
}

/**
 * Approves or rejects a parse. Rejecting a report that live charges cite as proof sends the
 * detected ones back to review; confirmed or invoiced ones block the rejection until staff
 * reject those charges first. Every change is audited in the same transaction.
 */
export async function reviewParserReport(input: {
  reportId: string;
  decision: 'approve' | 'reject';
  actorUserId: string;
  now: Date;
}): Promise<ParserReviewResult> {
  return db.transaction(async (tx) => {
    const [report] = await tx
      .select({ id: creditReports.id, clientId: creditReports.clientId, parseStatus: creditReports.parseStatus, parserReviewStatus: creditReports.parserReviewStatus })
      .from(creditReports)
      .where(eq(creditReports.id, input.reportId))
      .limit(1);
    if (!report) return refuse(404, 'REPORT_NOT_FOUND', 'Report not found');

    const approve = input.decision === 'approve';
    if (approve && report.parseStatus !== 'completed') return refuse(409, 'PARSE_NOT_COMPLETED', 'Only a completed parse can be approved');

    const to = approve ? 'approved' : 'rejected';
    if (!approve) {
      const cited = await tx
        .select({ id: deletionCharges.id, status: deletionCharges.status, matchSignals: deletionCharges.matchSignals })
        .from(deletionCharges)
        .where(and(eq(deletionCharges.proofReportId, input.reportId), ne(deletionCharges.status, 'rejected')));
      if (cited.some((charge) => charge.status === 'verified' || charge.status === 'invoiced')) {
        return refuse(409, 'CHARGES_CONFIRMED', 'Charges confirmed or invoiced on this report must be rejected before the report is');
      }
      for (const charge of cited.filter((row) => row.status === 'detected')) {
        await tx
          .update(deletionCharges)
          .set({ status: 'needs_review', matchSignals: withReviewReason(charge.matchSignals), updatedAt: input.now })
          .where(eq(deletionCharges.id, charge.id));
        await tx.insert(paymentAuditLog).values({
          id: randomUUID(),
          clientId: report.clientId,
          action: 'deletion_charge_needs_review',
          details: JSON.stringify({ deletion_charge_id: charge.id, from: 'detected', to: 'needs_review', reason: 'proof_report_rejected', credit_report_id: report.id }),
          performedById: input.actorUserId,
          createdAt: input.now,
        });
      }
    }

    await tx.update(creditReports).set({ parserReviewStatus: to }).where(eq(creditReports.id, input.reportId));
    await tx.insert(paymentAuditLog).values({
      id: randomUUID(),
      clientId: report.clientId,
      action: approve ? 'parser_review_approved' : 'parser_review_rejected',
      details: JSON.stringify({ credit_report_id: report.id, from: report.parserReviewStatus, to }),
      performedById: input.actorUserId,
      createdAt: input.now,
    });
    return { result: 'updated', parserReviewStatus: to };
  });
}
