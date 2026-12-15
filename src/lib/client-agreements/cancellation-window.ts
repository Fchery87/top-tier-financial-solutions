/**
 * The CROA Cancellation Window of one agreement, from the deadline recorded at signing (3 business days after
 * signing, computed by POST /api/portal/agreement/sign). Pure: no DB, no clock.
 */
export type CancellationWindowState = 'open' | 'closed' | 'not_applicable';

export function cancellationWindow(
  agreement: { status: string | null; cancellationDeadline: Date | null },
  now: Date,
): CancellationWindowState {
  if (agreement.status !== 'signed' || !agreement.cancellationDeadline) return 'not_applicable';
  return agreement.cancellationDeadline.getTime() > now.getTime() ? 'open' : 'closed';
}
