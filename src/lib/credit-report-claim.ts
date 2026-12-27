import { and, eq, isNull, lt, or, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import { creditReports } from '@/db/schema';
import { logServerEvent } from '@/lib/server-logger';

// Persist the unfinished stage with the claim, so even a process crash is recoverable.
export const APPROVAL_PENDING = 'Approval ingestion pending';
export const BILLING_PENDING = 'Billing checks pending';

export function retryWork(report: Pick<typeof creditReports.$inferSelect, 'parserReviewStatus' | 'parseStatus' | 'parseError' | 'parseStartedAt'>, now: Date) {
  if (report.parserReviewStatus !== 'approved' || isParseLockFresh(report.parseStartedAt, now)) return null;
  if (report.parseStatus === 'processing' && report.parseError === APPROVAL_PENDING) return 'approval' as const;
  if (report.parseStatus === 'completed' && report.parseError === BILLING_PENDING) return 'billing' as const;
  return null;
}

/** A late worker must never release the claim of its successor. */
export async function releaseReportClaim(reportId: string, claimedAt: Date, pending?: 'retry'): Promise<void> {
  let lost = false;
  try {
    const released = await db.update(creditReports).set({ parseStartedAt: null, parseError: pending ? BILLING_PENDING : null }).where(and(
      eq(creditReports.id, reportId), eq(creditReports.parseStartedAt, claimedAt),
    )).returning({ id: creditReports.id });
    lost = released.length === 0;
  } catch (error) {
    // The import succeeded; leave the claim to expire instead of marking the report failed.
    logServerEvent({ level: 'error', event: 'parse_lock_release_failed', resourceType: 'credit_report', resourceId: reportId, error });
  }
  if (lost) throw new ReportBusyError();
}

/** A parse that has been "processing" longer than this is presumed dead and may be claimed again. */
export const PROCESSING_STALE_MS = 30 * 60 * 1000;

/** Thrown when another parse already holds the report. The route maps it to HTTP 409. */
export class ReportBusyError extends Error {
  constructor() {
    super('This report is already being processed');
    this.name = 'ReportBusyError';
  }
}

export class ReportNotFoundError extends Error {
  constructor() {
    super('Credit report not found');
    this.name = 'ReportNotFoundError';
  }
}

/** True while a pipeline run holds the report: parse_started_at is set and under 30 minutes old. */
export function isParseLockFresh(parseStartedAt: Date | null | undefined, now: Date): boolean {
  return !!parseStartedAt && parseStartedAt.getTime() >= now.getTime() - PROCESSING_STALE_MS;
}

/**
 * Atomically moves a report into 'processing'. parse_started_at is the lock, whatever parse_status says
 * (the pipeline writes 'completed' before it is finished so findings can read the report): the claim
 * succeeds only when parse_started_at is null or over 30 minutes old, so only one of two concurrent
 * claims wins. The pipeline clears parse_started_at when it finishes (after billing), stops for review, or fails.
 *
 * reserveFileHash: a rejected report sits outside the one-live-copy-per-file index, so a re-parse of it would let
 * a same-file upload in and then lose to it after the report's rows were replaced. This moves a rejected report
 * back to needs_review in the claim itself, which puts it in the index first: a live copy makes the claim fail
 * with a unique violation (the callers map it to 409) before any row is touched. An idle rejected report is
 * unaffected until someone re-parses it.
 */
export async function claimReportForProcessing(
  executor: Pick<typeof db, 'update'>,
  reportId: string,
  now: Date,
  options: { reserveFileHash?: boolean } = {},
): Promise<boolean> {
  const staleBefore = new Date(now.getTime() - PROCESSING_STALE_MS);
  const claimed = await executor
    .update(creditReports)
    .set({
      parseStatus: 'processing',
      parseStartedAt: now,
      ...(options.reserveFileHash
        ? {
          parserReviewStatus: sql`case when ${creditReports.parserReviewStatus} = 'rejected' then 'needs_review' else ${creditReports.parserReviewStatus} end`,
          // A rejected upload may never have completed its first parse. Distinguish
          // it from an untouched upload even across a crash before the next write.
          parseError: sql`case when ${creditReports.parserReviewStatus} = 'rejected' then 'Staff review required' else ${creditReports.parseError} end`,
        }
        : {}),
    })
    .where(and(
      eq(creditReports.id, reportId),
      or(
        isNull(creditReports.parseStartedAt),
        lt(creditReports.parseStartedAt, staleBefore),
      ),
    ))
    .returning({ id: creditReports.id });
  return claimed.length > 0;
}
