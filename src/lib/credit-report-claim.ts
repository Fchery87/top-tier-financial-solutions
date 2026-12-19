import { and, eq, isNull, lt, or, sql } from 'drizzle-orm';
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

/**
 * Atomically moves a report into 'processing'. Returns false when another parse holds it and its
 * claim is under 30 minutes old, so only one of two concurrent claims wins. A report stuck in
 * 'processing' with no start time, or an older one, is taken over.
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
        sql`${creditReports.parseStatus} is distinct from 'processing'`,
        isNull(creditReports.parseStartedAt),
        lt(creditReports.parseStartedAt, staleBefore),
      ),
    ))
    .returning({ id: creditReports.id });
  return claimed.length > 0;
}
