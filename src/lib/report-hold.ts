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

/** The reports uploaded before this one whose held re-parse can keep its billing checks pending. */
export function heldReportsBefore<T extends { id: string; uploadedAt: Date | null; parserReviewStatus: string | null; rawData: string | null }>(
  report: Pick<T, 'id' | 'uploadedAt'>,
  reports: readonly T[],
): T[] {
  const uploaded = report.uploadedAt?.getTime();
  return reports.filter((other) => other.id !== report.id && isHeldReparse(other)
    && (uploaded === undefined || !other.uploadedAt || other.uploadedAt.getTime() <= uploaded));
}
