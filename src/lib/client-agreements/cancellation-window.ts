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

export type ClientCancellationRefusal = 'not_signed' | 'already_cancelled' | 'window_closed';
export type ClientCancellationDecision = { allowed: true } | { allowed: false; reason: ClientCancellationRefusal };

/**
 * Whether the client may cancel this agreement now. Only a signed agreement, and only strictly before the deadline
 * recorded at signing. The deadline is never recomputed here: POST /api/portal/agreement/sign stores it (3 business
 * days skipping Saturdays and Sundays; federal holidays are not skipped, so a weekday holiday inside the window can
 * make it a day shorter than a holiday-aware count, a known follow-up). A signed agreement without a deadline is
 * refused rather than guessed. Pure: no DB, no clock.
 */
export function decideClientCancellation(
  agreement: { status: string | null; cancellationDeadline: Date | null },
  now: Date,
): ClientCancellationDecision {
  if (agreement.status === 'cancelled') return { allowed: false, reason: 'already_cancelled' };
  if (agreement.status !== 'signed') return { allowed: false, reason: 'not_signed' };
  return cancellationWindow(agreement, now) === 'open' ? { allowed: true } : { allowed: false, reason: 'window_closed' };
}
