import { randomUUID } from 'crypto';
import { and, asc, eq, ne } from 'drizzle-orm';
import { db } from '@/db/client';
import { creditReports, deletionCharges, paymentAuditLog } from '@/db/schema';
import { canTransition } from '@/lib/deletion-charge-status';
import { claimReportForProcessing } from '@/lib/credit-report-claim';

export type ParserReviewResult =
  // transitioned: this call moved needs_review to approved and claimed the report for ingestion.
  // changed: this call changed the review status at all (false for a repeated decision).
  | { result: 'updated'; parserReviewStatus: 'approved' | 'rejected'; transitioned: boolean; changed: boolean }
  | { result: 'rejected'; status: 404 | 409; code: 'REPORT_NOT_FOUND' | 'PARSE_NOT_COMPLETED' | 'CHARGES_CONFIRMED' | 'REPORT_PROCESSING'; error: string };

const refuse = (status: 404 | 409, code: Extract<ParserReviewResult, { result: 'rejected' }>['code'], error: string): ParserReviewResult => ({ result: 'rejected', status, code, error });

function flagProofRejected(matchSignals: string | null, setReason: boolean): string {
  let base: Record<string, unknown> = {};
  try {
    const parsed: unknown = matchSignals ? JSON.parse(matchSignals) : {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) base = parsed as Record<string, unknown>;
  } catch {
    base = {};
  }
  // A charge already in review keeps its own reviewReason; the flag makes both reasons visible.
  return JSON.stringify({ ...base, ...(setReason ? { reviewReason: 'proof_report_rejected' } : {}), proofReportRejected: true });
}

function alreadyFlagged(matchSignals: string | null): boolean {
  try {
    return (JSON.parse(matchSignals ?? '{}') as { proofReportRejected?: unknown }).proofReportRejected === true;
  } catch {
    return false;
  }
}

class ConfirmedChargesError extends Error {}
class ReportProcessingError extends Error {}

/**
 * Approves or rejects a parse. Rejecting a report that live charges cite as proof sends the
 * detected ones back to review; confirmed or invoiced ones block the rejection until staff
 * reject those charges first. Every change is audited in the same transaction.
 *
 * Approving a needs_review report claims it for ingestion (parse_status 'processing') in the same
 * transaction and returns transitioned: true; the caller then runs the full pipeline exactly once.
 * A second approval finds it already approved and returns transitioned: false.
 */
export async function reviewParserReport(input: {
  reportId: string;
  decision: 'approve' | 'reject';
  actorUserId: string;
  now: Date;
}): Promise<ParserReviewResult> {
  try {
    return await db.transaction(async (tx) => {
      // The report row lock serializes this decision with deletion detection's write.
      const [report] = await tx
        .select({ id: creditReports.id, clientId: creditReports.clientId, parseStatus: creditReports.parseStatus, parserReviewStatus: creditReports.parserReviewStatus })
        .from(creditReports)
        .where(eq(creditReports.id, input.reportId))
        .for('update')
        .limit(1);
      if (!report) return refuse(404, 'REPORT_NOT_FOUND', 'Report not found');

      const approve = input.decision === 'approve';
      if (approve && report.parseStatus !== 'completed') return refuse(409, 'PARSE_NOT_COMPLETED', 'Only a completed parse can be approved');

      const to = approve ? 'approved' : 'rejected';
      if (!approve) {
        const cited = await tx
          .select({ id: deletionCharges.id, status: deletionCharges.status, matchSignals: deletionCharges.matchSignals })
          .from(deletionCharges)
          .where(and(eq(deletionCharges.proofReportId, input.reportId), ne(deletionCharges.status, 'rejected')))
          .orderBy(asc(deletionCharges.id))
          .for('update');
        if (cited.some((charge) => charge.status === 'verified' || charge.status === 'invoiced')) throw new ConfirmedChargesError();

        for (const charge of cited) {
          if (charge.status === 'detected' && canTransition('detected', 'needs_review')) {
            const moved = await tx
              .update(deletionCharges)
              .set({ status: 'needs_review', matchSignals: flagProofRejected(charge.matchSignals, true), updatedAt: input.now })
              .where(and(eq(deletionCharges.id, charge.id), eq(deletionCharges.status, 'detected')))
              .returning({ id: deletionCharges.id });
            if (moved.length === 0) throw new ConfirmedChargesError();
            await tx.insert(paymentAuditLog).values({
              id: randomUUID(),
              clientId: report.clientId,
              action: 'deletion_charge_needs_review',
              details: JSON.stringify({ deletion_charge_id: charge.id, from: 'detected', to: 'needs_review', reason: 'proof_report_rejected', credit_report_id: report.id }),
              performedById: input.actorUserId,
              createdAt: input.now,
            });
          } else if (charge.status === 'needs_review' && !alreadyFlagged(charge.matchSignals)) {
            const flagged = await tx
              .update(deletionCharges)
              .set({ matchSignals: flagProofRejected(charge.matchSignals, false), updatedAt: input.now })
              .where(and(eq(deletionCharges.id, charge.id), eq(deletionCharges.status, 'needs_review')))
              .returning({ id: deletionCharges.id });
            if (flagged.length === 0) throw new ConfirmedChargesError();
            await tx.insert(paymentAuditLog).values({
              id: randomUUID(),
              clientId: report.clientId,
              action: 'deletion_charge_proof_report_rejected',
              details: JSON.stringify({ deletion_charge_id: charge.id, status: 'needs_review', reason: 'proof_report_rejected', credit_report_id: report.id }),
              performedById: input.actorUserId,
              createdAt: input.now,
            });
          }
        }
      }

      if (report.parserReviewStatus === to) return { result: 'updated', parserReviewStatus: to, transitioned: false, changed: false } as const;
      await tx.update(creditReports).set({ parserReviewStatus: to }).where(eq(creditReports.id, input.reportId));
      // Only a report that was waiting for review has not been ingested; any other approval (for example of a
      // previously rejected one) just records the decision. The claim also shuts out a concurrent re-parse.
      const ingest = approve && report.parserReviewStatus === 'needs_review';
      if (ingest && !(await claimReportForProcessing(tx, input.reportId, input.now))) throw new ReportProcessingError();
      await tx.insert(paymentAuditLog).values({
        id: randomUUID(),
        clientId: report.clientId,
        action: approve ? 'parser_review_approved' : 'parser_review_rejected',
        details: JSON.stringify({ credit_report_id: report.id, from: report.parserReviewStatus, to }),
        performedById: input.actorUserId,
        createdAt: input.now,
      });
      return { result: 'updated', parserReviewStatus: to, transitioned: ingest, changed: true } as const;
    });
  } catch (error) {
    if (error instanceof ReportProcessingError) {
      return refuse(409, 'REPORT_PROCESSING', 'This report is being processed. Try again in a moment.');
    }
    if (error instanceof ConfirmedChargesError) {
      return refuse(409, 'CHARGES_CONFIRMED', 'Verified charges must be rejected, and invoiced charges voided or reversed, before this report can be rejected');
    }
    throw error;
  }
}
