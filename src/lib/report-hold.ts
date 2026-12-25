// A re-parse held for staff review keeps the previous approved rows and marks raw_data
// (credit-analysis holdForReview writes ingestionPending / parserReviewReason).
// Unparseable raw_data counts as held, the conservative reading.
export function pendingIngestion(raw: string | null | undefined): boolean {
  if (!raw) return false;
  try {
    const summary = JSON.parse(raw);
    return summary?.ingestionPending === true || !!summary?.parserReviewReason;
  } catch {
    return true;
  }
}

/**
 * A real held re-parse: the hold marker is present AND the report is not approved. A successful ingestion rewrites
 * raw_data without the marker and sets 'approved', so approved never reads as held. Rejecting a hold keeps the marker
 * and the old rows, so 'rejected' stays held (re-approval is a full ingest that assertReplaceable would refuse once cited).
 * Status alone is not enough: migration 0027 defaulted the column to 'needs_review' for every report imported before it,
 * and the REPARSE_CONFLICT catch in credit-analysis sets it without touching raw_data. Neither carries the marker.
 * A first-time held import has no citable rows, so treating it as held blocks nothing new.
 */
export function isHeldReparse(report: { parserReviewStatus: string | null; rawData: string | null | undefined }): boolean {
  return report.parserReviewStatus !== 'approved' && pendingIngestion(report.rawData);
}

/** What a report waiting for staff review would add, from the summary its hold recorded; null when not recorded. */
export function reviewCounts(report: { parserReviewStatus: string | null; rawData: string | null | undefined }): { accounts: number; items: number } | null {
  if (report.parserReviewStatus !== 'needs_review' || !report.rawData) return null;
  try {
    const summary = JSON.parse(report.rawData);
    const accounts = summary?.accountCount;
    const items = summary?.negativeItemCount;
    return typeof accounts === 'number' && typeof items === 'number' ? { accounts, items } : null;
  } catch {
    return null;
  }
}

/** The client's other reports whose held re-parse can keep this one's billing checks pending, whatever the upload order. */
export function otherHeldReports<T extends { id: string; parserReviewStatus: string | null; rawData: string | null }>(reportId: string, reports: readonly T[]): T[] {
  return reports.filter((other) => other.id !== reportId && isHeldReparse(other));
}
