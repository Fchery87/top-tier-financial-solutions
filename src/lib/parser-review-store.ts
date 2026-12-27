import { randomUUID } from 'crypto';
import { and, asc, eq, ne } from 'drizzle-orm';
import { db } from '@/db/client';
import { creditAnalyses, creditReports, deletionCharges, paymentAuditLog } from '@/db/schema';
import { encryptMatchSignals, readableMatchSignals } from '@/lib/db-encryption';
import { canTransition } from '@/lib/deletion-charge-status';
import type { ReviewReason } from '@/lib/deletion-review-reasons';
import { APPROVAL_PENDING, BILLING_PENDING, claimReportForProcessing, isParseLockFresh, retryWork } from '@/lib/credit-report-claim';
import { assertReplaceable, ReparseConflict } from '@/lib/report-reparse';
import { pendingIngestion } from '@/lib/report-hold';
import { uniqueViolationConstraint } from '@/lib/unique-violation';

export type ParserReviewResult =
  // transitioned: this call moved needs_review to approved and claimed the report for ingestion.
  // changed: this call changed the review status at all (false for a repeated decision).
  | { result: 'updated'; parserReviewStatus: 'approved' | 'rejected'; transitioned: boolean; changed: boolean; resumed?: boolean }
  | { result: 'rejected'; status: 404 | 409; code: 'REPORT_NOT_FOUND' | 'PARSE_NOT_COMPLETED' | 'CHARGES_CONFIRMED' | 'REPORT_PROCESSING' | 'DUPLICATE_REPORT' | 'REPORT_IS_BILLING_EVIDENCE'; error: string };

const refuse = (status: 404 | 409, code: Extract<ParserReviewResult, { result: 'rejected' }>['code'], error: string): ParserReviewResult => ({ result: 'rejected', status, code, error });

function flagProofRejected(matchSignals: string | null, setReason: boolean): string | null {
  const plain = readableMatchSignals(matchSignals);
  let base: Record<string, unknown> = {};
  try {
    const parsed: unknown = matchSignals === null ? {} : JSON.parse(plain ?? '');
    // Damaged evidence stays as it is: replacing it would drop what it held and let the charge be verified.
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return matchSignals;
    base = parsed as Record<string, unknown>;
  } catch {
    return matchSignals;
  }
  // A charge already in review keeps its own reviewReason; the flag makes both reasons visible.
  const updated = JSON.stringify({ ...base, ...(setReason ? { reviewReason: 'proof_report_rejected' satisfies ReviewReason } : {}), proofReportRejected: true });
  return encryptMatchSignals(updated) ?? updated;
}

function alreadyFlagged(matchSignals: string | null): boolean {
  const plain = readableMatchSignals(matchSignals);
  try {
    return (JSON.parse(plain ?? '{}') as { proofReportRejected?: unknown }).proofReportRejected === true;
  } catch {
    return false;
  }
}

class ConfirmedChargesError extends Error {}
class ReportProcessingError extends Error {}

async function hasAnalysis(executor: Pick<typeof db, 'select'>, reportId: string): Promise<boolean> {
  const rows = await executor
    .select({ id: creditAnalyses.id })
    .from(creditAnalyses)
    .where(eq(creditAnalyses.creditReportId, reportId))
    .limit(1);
  return rows.length > 0;
}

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
        .select({ id: creditReports.id, clientId: creditReports.clientId, parseStatus: creditReports.parseStatus, parseStartedAt: creditReports.parseStartedAt, parserReviewStatus: creditReports.parserReviewStatus, rawData: creditReports.rawData, parsedAt: creditReports.parsedAt, parseError: creditReports.parseError })
        .from(creditReports)
        .where(eq(creditReports.id, input.reportId))
        .for('update')
        .limit(1);
      if (!report) return refuse(404, 'REPORT_NOT_FOUND', 'Report not found');

      const approve = input.decision === 'approve';
      // parse_started_at is the pipeline lock ('completed' is written before the pipeline ends), so neither decision
      // can start a second pipeline or decide on a half-ingested report. A rejection made while a run holds the lock
      // would be overwritten by that run's final write (it sets 'approved') and the rejected report would be billed.
      if (isParseLockFresh(report.parseStartedAt, input.now)) throw new ReportProcessingError();
      const resume = approve && retryWork(report, input.now);
      if (resume) {
        await tx.update(creditReports).set({ parseStartedAt: input.now }).where(eq(creditReports.id, report.id));
        await tx.insert(paymentAuditLog).values({ id: randomUUID(), clientId: report.clientId,
          action: 'parser_review_resumed', details: JSON.stringify({ credit_report_id: report.id, stage: resume }),
          performedById: input.actorUserId, createdAt: input.now });
        return { result: 'updated', parserReviewStatus: 'approved', transitioned: resume === 'approval', changed: false, resumed: true } as const;
      }
      // Checked after the lock: a live run's report reads 'processing', and that must answer REPORT_PROCESSING.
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
      const ingest = approve && (report.parserReviewStatus === 'needs_review' || pendingIngestion(report.rawData) || !(await hasAnalysis(tx, input.reportId)));
      // A re-ingest would replace the rows a charge cites. Refuse before claiming or reading storage, so the
      // prior approved snapshot stays intact and the report is not stranded in needs_review by a doomed parse.
      if (ingest && report.parsedAt) await assertReplaceable(tx, input.reportId);
      // The row is locked above. A billing-only re-approval needs the same exclusive claim,
      // but its already-ingested proof must remain completed for billing to read it.
      await tx.update(creditReports).set({
        parserReviewStatus: to,
        ...(approve ? { parseError: ingest ? APPROVAL_PENDING : BILLING_PENDING } : {}),
        ...(!approve && report.parseStartedAt ? { parseStartedAt: null, ...(report.parseStatus === 'processing' ? { parseStatus: 'failed' } : {}) } : {}),
        ...(approve && !ingest ? { parseStartedAt: input.now } : {}),
      }).where(eq(creditReports.id, input.reportId));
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
    // Approving a rejected report puts it back under the one-live-copy-per-file index; a newer upload may hold the slot.
    if (uniqueViolationConstraint(error) === 'credit_reports_client_file_hash_live_key') {
      return refuse(409, 'DUPLICATE_REPORT', 'A live copy of this file already exists for this client, so this report cannot be approved.');
    }
    if (error instanceof ReparseConflict && error.code === 'REPORT_IS_BILLING_EVIDENCE') {
      return refuse(409, 'REPORT_IS_BILLING_EVIDENCE', error.message);
    }
    if (error instanceof ConfirmedChargesError) {
      return refuse(409, 'CHARGES_CONFIRMED', 'Verified charges must be rejected, and invoiced charges voided or reversed, before this report can be rejected');
    }
    throw error;
  }
}
