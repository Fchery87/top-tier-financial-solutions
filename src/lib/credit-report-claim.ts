import { and, eq, isNull, lt, or } from 'drizzle-orm';
import { db } from '@/db/client';
import { creditReports } from '@/db/schema';

/** A parse that has been "processing" longer than this is presumed dead and may be claimed again. */
export const PROCESSING_STALE_MS = 30 * 60 * 1000;

/** Thrown when another parse already holds the report. The route maps it to HTTP 409. */
export class ReportBusyError extends Error {
  constructor() {
    super('This report is already being processed');
    this.name = 'ReportBusyError';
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
 * claims wins. The pipeline clears parse_started_at when it finishes, stops for review, or fails.
 */
export async function claimReportForProcessing(
  executor: Pick<typeof db, 'update'>,
  reportId: string,
  now: Date,
): Promise<boolean> {
  const staleBefore = new Date(now.getTime() - PROCESSING_STALE_MS);
  const claimed = await executor
    .update(creditReports)
    .set({ parseStatus: 'processing', parseStartedAt: now })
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
